// Task storage: `tasks/<id>/events.ndjson` of the project's state folder (state.ts) is the source of truth and the
// state is rebuilt from it. Same layout as the claudestrator CLI and plugin, so either can pick a task up.
import { readIntent } from './handoff-intent';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { INFO_EVENTS, STATE_EVENTS, TASK_ID } from './protocol';
import { replay, transition, nextAction, TASK_FILES } from './machine';
import { deriveTaskId } from './intake';
import type { TaskEntry } from './view';
import type { NextAction } from './machine';
import type { Config, Effort, EventBody, IntakeSettings, EventOf, OrchEvent, NewEvent, Pipeline, Source, TaskGroup, TaskInstruction, TaskState, TransitionErrorCode } from './types';
import type { TranscriptItem } from './wire';
import type { StateLayout } from './state';
import { EngineError } from './errors';

/** How many tasks' events the cache holds: the running ones and the ones on screen are always among them. */
const EVENT_TASKS = 40;


/**
 * What a lock or lease file holds: the pid of the process that took it, then a token of that take. The pid says which
 * process holds it (`run.lease` names the window); the token tells one take from the next, also within one process.
 */
const holderLine = (): string => `${process.pid} ${crypto.randomBytes(8).toString('hex')}\n`;
const pidOf = (text: string): number => Number(text.trim().split(/\s+/)[0]);

/** Whether the process a lock file names is gone (it crashed holding the lock). */
function holderGone(text: string): boolean {
  const pid = pidOf(text);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** A lock or lease file's text and age, or null when it is gone. */
async function readHolder(file: string): Promise<{ text: string; ageMs: number } | null> {
  try {
    const [text, st] = await Promise.all([fs.promises.readFile(file, 'utf8'), fs.promises.stat(file)]);
    return { text, ageMs: Date.now() - st.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Removes a lock or lease file only while it still holds `text`: what this process took, or the stale take it judged.
 * Another process that took it meanwhile keeps its own. What is left open is the moment between this read and the
 * removal, not the whole length of a run as before.
 */
async function removeIfHeld(file: string, text: string): Promise<void> {
  const now = await fs.promises.readFile(file, 'utf8').catch(() => null);
  if (now === text) await fs.promises.rm(file, { force: true });
}

/** How often a running task's lease is renewed, and how long one goes unrenewed before it counts as abandoned. */
const LEASE_RENEW_MS = 10000;
/**
 * A lease whose process is alive counts as held for this long without a renewal: the holder renews every 10 s, so a
 * silence of minutes means it is hung or its pid was reused, while a short one only means a clock that jumped (a laptop
 * waking from sleep) before the holder's timer fired. A process that is gone frees its lease at once.
 */
const LEASE_STALE_MS = 10 * 60 * 1000;
const LEASE_FILE = 'run.lease';
/** In a task's folder while something writes its log: `locked` holds it. */
const LOCK_FILE = '.lock';

/** In a workspace's `.orch` while its tasks move to the work directory (state-move.ts): no task starts there meanwhile. */
const MOVING_FILE = 'moving';

/** Whether a live process is moving the tasks out of this `.orch` now. */
async function movingNow(root: string): Promise<boolean> {
  const held = await readHolder(path.join(root, MOVING_FILE));
  return held !== null && !holderGone(held.text);
}

/**
 * Marks `.orch` as moving, or throws when another live process is moving it. Returns the release. One that crashed
 * holding it is taken over.
 */
async function startMoving(root: string): Promise<() => Promise<void>> {
  const file = path.join(root, MOVING_FILE);
  const mine = holderLine();
  for (;;) {
    try {
      await fs.promises.writeFile(file, mine, { flag: 'wx' });
      return () => removeIfHeld(file, mine);
    } catch (e) {
      // No `.orch`: nothing there to move, and nothing to mark.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return async () => undefined;
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const held = await readHolder(file);
      if (held === null) continue;
      if (!holderGone(held.text)) throw new EngineError('busy', "This project's tasks are being moved already, here or in another window");
      await removeIfHeld(file, held.text);
    }
  }
}

/** Whether a process with this pid is there (EPERM: it is, under another user). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The leases this process holds, by file, with the task service that took each. Two engines live in one extension
 * host when the workspace folder changes while a task runs: the new one must see the old one's run as elsewhere too.
 */
const leasesHere = new Map<string, object>();

/** The pid of another live process (or another engine of this one) holding this lease and renewing it, or null. */
async function otherHolder(file: string, me?: object): Promise<number | null> {
  const here = leasesHere.get(file);
  if (here !== undefined) return here === me ? null : process.pid;
  const held = await readHolder(file);
  return held ? liveHolder(held) : null;
}

/** The pid of the live process that holds this lease, or null when it is stale, ours or names no process. */
function liveHolder({ text, ageMs }: { text: string; ageMs: number }): number | null {
  const pid = pidOf(text);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  return ageMs < LEASE_STALE_MS && alive(pid) ? pid : null;
}

/**
 * Cross-process mutex on a lock file (O_EXCL create), held for a read-transition-append. Only the claudestrator CLI or
 * plugin can hold it besides this process; waiting for them is a timer, so the extension host keeps running meanwhile.
 * A lock left by a crashed process is taken over at once, one older than `staleMs` (a holder that hangs) as well.
 * The folder must be there: a task deleted while its run still ends does not come back as a folder with one event.
 */
async function withLock<T>(file: string, fn: () => Promise<T>, { timeoutMs = 10000, staleMs = 10000 }: { timeoutMs?: number; staleMs?: number } = {}): Promise<T> {
  const started = Date.now();
  const mine = holderLine();
  for (;;) {
    try {
      await fs.promises.writeFile(file, mine, { flag: 'wx' });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${path.dirname(file)} is gone (the task was deleted)`);
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const held = await readHolder(file);
      if (held === null) continue; // released between our open and the read
      if (held.ageMs > staleMs || holderGone(held.text)) {
        await removeIfHeld(file, held.text);
        continue;
      }
      if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs}ms waiting for ${file}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  try {
    return await fn();
  } finally {
    // Ours only: one held past `staleMs` may have been taken over, and the new holder's stays.
    await removeIfHeld(file, mine);
  }
}

/**
 * Append-only NDJSON log of one task. A torn last line (a crash mid-write) is ignored on read
 * and cut off by the next append.
 */
class EventStore {
  file: string;
  readonly #log: ((message: string) => void) | undefined;

  constructor(file: string, log?: (message: string) => void) {
    this.file = file;
    this.#log = log;
  }

  /** The events, read without blocking; none when there is no log yet. */
  async read(): Promise<OrchEvent[]> {
    return (await this.readAll()).events;
  }

  /** The events, and the bytes of the log's whole lines they were read from: where reading what follows starts. */
  async readAll(): Promise<{ events: OrchEvent[]; bytes: number }> {
    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(this.file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { events: [], bytes: 0 };
      throw e;
    }
    const bytes = buf.lastIndexOf(0x0a) + 1;
    return { events: this.parse(buf.toString('utf8', 0, bytes)), bytes };
  }

  /**
   * The events of the whole lines after byte `from`, where an earlier reading ended, and where this one ends. Null when
   * the byte before `from` is no line's end, or the log is shorter: it was rewritten, not appended to.
   */
  async readFrom(from: number): Promise<{ events: OrchEvent[]; bytes: number } | null> {
    if (from <= 0) return null;
    const handle = await fs.promises.open(this.file, 'r');
    try {
      const { size } = await handle.stat();
      if (size < from) return null;
      const buf = Buffer.alloc(size - from + 1);
      const { bytesRead } = await handle.read(buf, 0, buf.length, from - 1);
      if (bytesRead !== buf.length || buf[0] !== 0x0a) return null;
      const end = buf.lastIndexOf(0x0a);
      return { events: this.parse(buf.toString('utf8', 1, end + 1)), bytes: from + end };
    } finally {
      await handle.close();
    }
  }

  /**
   * The log's complete lines as events; a torn last line is left out. A line in the middle that is no event (a write
   * that interleaved with another, a hand edit) is skipped and reported: the rest of the task stays readable, and a
   * state event that went with it shows up as a log that does not replay, which is the one that is really broken.
   */
  parse(text: string): OrchEvent[] {
    const events: OrchEvent[] = [];
    text
      .split('\n')
      .slice(0, -1)
      .forEach((line, i) => {
        if (line.trim() === '') return;
        let e: unknown;
        try {
          e = JSON.parse(line);
        } catch {
          this.#log?.(`${this.file}:${i + 1}: not valid JSON, skipped`);
          return;
        }
        if (!isEvent(e)) {
          this.#log?.(`${this.file}:${i + 1}: not an event, skipped`);
          return;
        }
        events.push(e);
      });
    return events;
  }

  /**
   * Appends an event as the number after the last one, which the caller passes when it knows it, else it is read. The
   * folder must be there: one gone (deleted, or moved to the work directory) does not come back with this event alone.
   */
  async append(event: NewEvent, seq?: number): Promise<OrchEvent> {
    const torn = await this.cutTornTail();
    const stored = { seq: seq !== undefined && !torn ? seq : lastSeq(await this.read()) + 1, ...event } as OrchEvent;
    const handle = await fs.promises.open(this.file, 'a');
    try {
      await handle.appendFile(`${JSON.stringify(stored)}\n`);
      // What a crash must not lose: a step's end, a commit, a push. The rest is rewritten by the run that goes on.
      if (MILESTONES.has(stored.type)) await handle.sync();
    } finally {
      await handle.close();
    }
    return stored;
  }

  /** Cuts a torn last line off, and says whether there was one. Only its last byte is read when there is none. */
  async cutTornTail(): Promise<boolean> {
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(this.file, 'r');
    } catch {
      return false;
    }
    try {
      const { size } = await handle.stat();
      const last = Buffer.alloc(1);
      if (size === 0 || ((await handle.read(last, 0, 1, size - 1)).bytesRead === 1 && last[0] === 0x0a)) return false;
    } finally {
      await handle.close();
    }
    const buf = await fs.promises.readFile(this.file);
    await fs.promises.truncate(this.file, buf.lastIndexOf(0x0a) + 1);
    return true;
  }
}

/** Events whose loss in a crash would repeat work that cost money or reached the outside: they are fsynced. */
const MILESTONES = new Set<string>(['stage_completed', 'committed', 'published']);

const isEvent = (e: unknown): e is OrchEvent => typeof e === 'object' && e !== null && typeof (e as { type?: unknown }).type === 'string' && typeof (e as { seq?: unknown }).seq === 'number';

/** The number of the last event: events skipped from a log leave gaps, so the count is not the next number. */
const lastSeq = (events: readonly OrchEvent[]): number => events[events.length - 1]?.seq ?? 0;

/** What `start` needs to create a task. */
interface StartRequest {
  taskId?: string | undefined;
  input: string;
  title?: string | undefined;
  source: Source;
  scenario?: string | undefined;
  scenarioName?: string | undefined;
  scenarioLabel?: string | undefined;
  group?: TaskGroup | undefined;
  baseBranch?: string | undefined;
  instructions?: TaskInstruction[] | undefined;
  auto: boolean;
  pipeline: Pick<Pipeline, 'mode' | 'stages' | 'reviewLoop' | 'prPush' | 'prPost' | 'prPostWhen'>;
  config: Pick<Config, 'limits' | 'repos' | 'context' | 'git'>;
  effort?: Record<string, Effort> | undefined;
  model?: Record<string, string> | undefined;
  stepInstructions?: Record<string, string> | undefined;
  intake?: IntakeSettings | undefined;
}

/** Why a dispatch was refused: the state machine's reason, or an event that is not one to dispatch. */
type DispatchErrorCode = TransitionErrorCode | 'handoff_pending' | 'invalid_event' | 'use_start';

type DispatchResult =
  | { ok: true; event: OrchEvent; state: TaskState; next: NextAction }
  | { ok: false; error: { code: DispatchErrorCode; message: string }; state: TaskState | null };

interface AppendArgs {
  taskId: string;
  event: NewEvent;
  next?: TaskState | undefined;
}

interface CreatedArgs {
  taskId: string;
  req: StartRequest;
  scenario: string;
}

interface RejectArgs {
  taskId: string;
  state: TaskState | null;
  body: unknown;
  error: { code: DispatchErrorCode; message: string };
}

interface AppendTranscriptArgs {
  taskId: string;
  key: string;
  item: unknown;
}

interface ReadTranscriptArgs {
  taskId: string;
  key: string;
  limit?: number | undefined;
}

class TaskService {
  layout: StateLayout;
  root: string;
  currentFile: string;
  now: () => Date;
  onAppend: ((taskId: string, event: OrchEvent) => void) | undefined;
  readonly #log: (level: string, message: string, taskId?: string) => void;
  /** A task's folder was gone when a write came: the host looks again for where the tasks are. */
  readonly #onGone: ((taskId: string) => void) | undefined;
  readonly #leaseRenewMs: number;
  /**
   * Each task's state, with the signature of the log it was read from, and its events while the task is among the
   * EVENT_TASKS asked for last: the list reads every task's state, and a long history's events stay on disk.
   */
  cache: Map<string, CacheEntry>;
  /** The tasks whose events the cache holds, the one asked for longest ago first. */
  readonly #withEvents = new Set<string>();
  /** The events file's signature right after this process's last append to it, per task. */
  written = new Map<string, string>();
  /**
   * Transcript lines not written yet, per file, and each file's chain of writes and reads: one file's lines stay in
   * order, and a read sees the file between two writes, never during one.
   */
  queued = new Map<string, string[]>();
  writes = new Map<string, Promise<void>>();

  constructor({ layout, now, onAppend, onGone, log, leaseRenewMs }: { layout: StateLayout; now?: (() => Date) | undefined; onAppend?: ((taskId: string, event: OrchEvent) => void) | undefined; onGone?: ((taskId: string) => void) | undefined; log?: ((level: string, message: string, taskId?: string) => void) | undefined; leaseRenewMs?: number | undefined }) {
    this.#log = log ?? (() => undefined);
    this.#onGone = onGone;
    this.#leaseRenewMs = leaseRenewMs ?? LEASE_RENEW_MS;
    this.layout = layout;
    this.root = layout.tasks;
    this.currentFile = layout.current;
    this.now = now || (() => new Date());
    this.onAppend = onAppend;
    this.cache = new Map();
  }

  async ensureRoot(): Promise<void> {
    await this.layout.ensure();
  }

  /** The task last started here (`current`), shared with the CLI. */
  async currentTask(): Promise<string | null> {
    const id = (await fs.promises.readFile(this.currentFile, 'utf8').catch(() => '')).trim();
    return id && TASK_ID.test(id) && (await this.exists(id)) ? id : null;
  }

  async setCurrent(taskId: string): Promise<void> {
    await this.ensureRoot();
    await fs.promises.writeFile(this.currentFile, `${taskId}\n`);
  }

  async clearCurrent(): Promise<void> {
    await fs.promises.rm(this.currentFile, { force: true });
  }

  dir(taskId: string): string {
    if (!TASK_ID.test(taskId)) throw new Error(`invalid task id "${taskId}"`);
    return path.join(this.root, taskId);
  }

  /** Each task's writes in this process, one after another: a dispatch reads, decides and appends with nothing between. */
  queues = new Map<string, Promise<unknown>>();

  /** Runs `fn` with the task's log to itself: after this process's earlier writes to it, and under its lock file. */
  locked<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const lock = path.join(this.dir(taskId), LOCK_FILE);
    const run = (this.queues.get(taskId) ?? Promise.resolve()).then(() => withLock(lock, fn));
    const tail = run.catch(() => undefined);
    this.queues.set(taskId, tail);
    void tail.then(() => {
      if (this.queues.get(taskId) === tail) this.queues.delete(taskId);
    });
    return run;
  }

  /** The task's state as its log is now, read without blocking (and cached as `state` keeps it); null without a log. */
  async current(taskId: string): Promise<TaskState | null> {
    const file = path.join(this.dir(taskId), TASK_FILES.events);
    const sig = await signatureAsync(file);
    if (!sig) return null;
    const hit = this.cache.get(taskId);
    if (hit && hit.sig === sig) return hit.state;
    // Another process appended (a window, the background engine, the CLI): what it added, on what was read before.
    const grown = hit && (await this.#grown(taskId, hit));
    if (grown) {
      this.#remember(taskId, { sig, ...grown });
      return grown.state;
    }
    const { events, bytes } = await this.store(taskId).readAll();
    const state = this.#replay(taskId, events);
    this.#remember(taskId, { sig, state, events, bytes });
    return state;
  }

  /**
   * The cached state and events with what was appended to the log since they were read, or null when that cannot be:
   * the events left the cache, or the log was rewritten (it is shorter, or does not go on from the last event).
   */
  async #grown(taskId: string, hit: CacheEntry): Promise<Required<Omit<CacheEntry, 'sig'>> | null> {
    const { events, bytes } = hit;
    if (!events || bytes === undefined) return null;
    const added = await this.store(taskId)
      .readFrom(bytes)
      .catch(() => null);
    if (!added || (added.events[0] && added.events[0].seq !== lastSeq(events) + 1)) return null;
    let state = hit.state;
    for (const event of added.events) {
      const r = transition(state, event);
      if (r.ok) state = r.state;
      else this.#skipped(taskId, event, r.error.message);
    }
    // Grown in place, as an append here grows it: a long log is not copied for each event.
    events.push(...added.events);
    return { state, events, bytes: added.bytes };
  }

  /** Replays a log; an event recorded under rules since tightened is skipped and said so, not made a corrupt task. */
  #replay(taskId: string, events: OrchEvent[]): TaskState {
    return replay(events, (event, message) => this.#skipped(taskId, event, message));
  }

  #skipped(taskId: string, event: OrchEvent, message: string): void {
    this.#log('warn', `${event.type} #${event.seq} no longer applies and is skipped: ${message}`, taskId);
  }

  /** Caches a task's state, and its events among the last EVENT_TASKS: the oldest other task's events go. */
  #remember(taskId: string, entry: CacheEntry): void {
    this.cache.set(taskId, entry);
    this.#withEvents.delete(taskId);
    if (!entry.events) return;
    this.#withEvents.add(taskId);
    for (const id of this.#withEvents) {
      if (this.#withEvents.size <= EVENT_TASKS) break;
      this.#withEvents.delete(id);
      const old = this.cache.get(id);
      if (old) this.cache.set(id, { sig: old.sig, state: old.state });
    }
  }

  store(taskId: string): EventStore {
    return new EventStore(path.join(this.dir(taskId), TASK_FILES.events), (message) => this.#log('warn', message, taskId));
  }

  /**
   * Appends to a task's log. When the cached state was read from the log as it was, it follows the append (`next`, or
   * the same state for an informational event) instead of being replayed from the file on the next read.
   */
  async append({ taskId, event, next }: AppendArgs): Promise<OrchEvent> {
    const store = this.store(taskId);
    const hit = this.cache.get(taskId);
    const events = hit && hit.events && hit.sig === (await signatureAsync(store.file)) ? hit.events : undefined;
    const stored = await store.append(event, events ? lastSeq(events) + 1 : undefined).catch((e: NodeJS.ErrnoException) => {
      throw e.code === 'ENOENT' ? this.#gone(taskId) : e;
    });
    const sig = await signatureAsync(store.file);
    this.written.set(taskId, sig);
    // A new object for a new log, also when nothing changed: what is derived from a state (steps, cost) is cached by
    // it. The events array is the same one, grown in place: copying a long log for each event made a run quadratic.
    if (hit && events && stored.seq === lastSeq(events) + 1) {
      events.push(stored);
      // Read to its end before (no torn line), it is read to its end after this line too.
      const bytes = hit.bytes !== undefined && hit.bytes === sizeOf(hit.sig) ? sizeOf(sig) : undefined;
      this.#remember(taskId, { sig, state: next ?? { ...hit.state }, events, bytes });
    } else this.#forget(taskId);
    // The event is written: a listener that throws is no reason to tell the caller it was not.
    try {
      this.onAppend?.(taskId, stored);
    } catch (e) {
      this.#log('error', `a listener of the task's log failed: ${(e as Error).message}`, taskId);
    }
    return stored;
  }

  /**
   * Whether the events file is as this process last wrote it. A file watcher then reports a change that `onAppend`
   * has already announced, and refreshing again would only repeat the same work.
   */
  async isOwnWrite(taskId: string): Promise<boolean> {
    const mine = this.written.get(taskId);
    return mine !== undefined && mine === (await signatureAsync(path.join(this.dir(taskId), TASK_FILES.events)));
  }

  async exists(taskId: string): Promise<boolean> {
    return TASK_ID.test(taskId) && (await signatureAsync(path.join(this.dir(taskId), TASK_FILES.events))) !== '';
  }

  /**
   * The id a new task gets, and whether a task with it exists (starting it then continues that task).
   * Same Jira issue or Confluence page → the same task. A description always gets a fresh id.
   * A readiness check or audit that already finished is not continued: checking again is a new run (`CP-1-check-2`).
   */
  async idFor({ taskId: given, source, scenario = 'deliver' }: { taskId?: string | undefined; source: Source; scenario?: string }): Promise<{ taskId: string; exists: boolean }> {
    if (given) return { taskId: given, exists: await this.exists(given) };
    const base = deriveTaskId({ source, now: this.now(), scenario });
    let taskId = base;
    if (source.kind === 'text') {
      for (let n = 2; await this.exists(taskId); n++) taskId = `${base}-${n}`;
      return { taskId, exists: false };
    }
    // A report, or a pull request's review, run again after one finished is a new run: the code may have moved.
    if (scenario !== 'deliver' || source.kind === 'pr') for (let n = 2; (await this.exists(taskId)) && (await this.finished(taskId)); n++) taskId = `${base}-${n}`;
    return { taskId, exists: await this.exists(taskId) };
  }

  /**
   * Creates a task, or returns the existing one `idFor` points at. A description's id is minute-granular, so two made
   * in one minute are told apart under the lock, where `idFor`'s look at the folder is already stale: the second gets
   * `-2`, never the first one's task.
   */
  async start(req: StartRequest): Promise<{ taskId: string; created: boolean; state: TaskState }> {
    const scenario = req.scenario || 'deliver';
    const first = await this.idFor({ taskId: req.taskId, source: req.source, scenario });
    if (first.exists) return { taskId: first.taskId, created: false, state: await this.state(first.taskId) };
    const fresh = !req.taskId && req.source.kind === 'text';
    const base = first.taskId;
    // One made in .orch while its tasks move would stay behind them, and keep the project there.
    if (this.layout.legacy && (await movingNow(this.layout.root))) throw new EngineError('busy', "This project's tasks are moving to the work directory: start the task once they have");
    await this.ensureRoot();
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      const event = this.#created({ taskId: id, req, scenario });
      const r = transition(null, event);
      if (!r.ok) throw new Error(r.error.message);
      await fs.promises.mkdir(this.dir(id), { recursive: true });
      const started = await this.locked(id, async () => {
        const there = await this.current(id);
        if (there) return fresh ? null : { taskId: id, created: false, state: there };
        await this.append({ taskId: id, event });
        return { taskId: id, created: true, state: r.state };
      });
      if (started) return started;
    }
  }

  #created({ taskId, req, scenario }: CreatedArgs): EventOf<'task_created'> {
    return {
      type: 'task_created',
      taskId,
      input: req.input,
      ...(req.title && { title: req.title }),
      source: req.source,
      ...(scenario !== 'deliver' && { scenario }),
      ...(req.scenarioName && { scenarioName: req.scenarioName, scenarioLabel: req.scenarioLabel }),
      ...(req.group && { group: req.group }),
      ...(req.baseBranch && { baseBranch: req.baseBranch }),
      ...(req.instructions && req.instructions.length && { instructions: req.instructions }),
      auto: req.auto,
      pipeline: { mode: req.pipeline.mode, stages: req.pipeline.stages, reviewLoop: req.pipeline.reviewLoop, ...(req.pipeline.prPush && { prPush: req.pipeline.prPush }), ...(req.pipeline.prPost && { prPost: req.pipeline.prPost }), ...(req.pipeline.prPostWhen && { prPostWhen: req.pipeline.prPostWhen }) },
      limits: { reviewRounds: req.config.limits.reviewRounds, gateAttempts: req.config.limits.gateAttempts },
      knownRepos: Object.keys(req.config.repos),
      contextFiles: req.config.context ?? [],
      gitMode: (req.config.git && req.config.git.mode) || 'branch',
      ...(req.effort && Object.keys(req.effort).length && { effort: req.effort }),
      ...(req.model && Object.keys(req.model).length && { model: req.model }),
      ...(req.stepInstructions && Object.keys(req.stepInstructions).length && { stepInstructions: req.stepInstructions }),
      ...(req.intake && { intake: req.intake }),
      at: this.now().toISOString(),
    };
  }

  /** The task's events, read once per change of its log; callers do not change the array. */
  async events(taskId: string): Promise<OrchEvent[]> {
    const state = await this.state(taskId);
    const hit = this.cache.get(taskId);
    if (hit && hit.state === state && hit.events) {
      // Asked for again: the last to lose its events.
      this.#withEvents.delete(taskId);
      this.#withEvents.add(taskId);
      return hit.events;
    }
    // Its events had gone from the cache: read again, with the state they replay to.
    const file = path.join(this.dir(taskId), TASK_FILES.events);
    const sig = await signatureAsync(file);
    const { events, bytes } = await this.store(taskId).readAll();
    this.#remember(taskId, { sig, state: hit && hit.sig === sig ? hit.state : this.#replay(taskId, events), events, bytes });
    return events;
  }

  #forget(taskId: string): void {
    this.cache.delete(taskId);
    this.#withEvents.delete(taskId);
  }

  async finished(taskId: string): Promise<boolean> {
    try {
      return (await this.state(taskId)).status === 'done';
    } catch {
      return false;
    }
  }

  /** The task's state: its log replayed, kept until the log changes because the UI asks often. Throws for no task. */
  async state(taskId: string): Promise<TaskState> {
    const state = await this.current(taskId);
    if (!state) throw new Error(`no task "${taskId}"`);
    return state;
  }

  /** The single entry point for changing a task: validate, transition, then persist, or log the rejection. */
  dispatch(taskId: string, body: EventBody): Promise<DispatchResult> {
    return this.locked(taskId, () => this.dispatchUnlocked(taskId, body));
  }

  async dispatchUnlocked(taskId: string, body: EventBody): Promise<DispatchResult> {
    // Under the lock the cached state is current unless another process appended, which its signature shows.
    const state = await this.current(taskId);
    if (!body || typeof body.type !== 'string' || !STATE_EVENTS.has(body.type)) {
      return this.reject({ taskId, state, body, error: { code: 'invalid_event', message: `unknown event type ${body && (body as { type?: string }).type}` } });
    }
    if (body.type === 'task_created') return this.reject({ taskId, state, body, error: { code: 'use_start', message: 'tasks are created with start()' } });
    // A handoff not settled: the other machine may have the task already, and a run here would make two.
    if (body.type === 'resumed') {
      const intent = await readIntent(this.dir(taskId));
      if (intent) return this.reject({ taskId, state, body, error: { code: 'handoff_pending', message: `task ${taskId} is being handed to ${intent.to}, and it is not known yet whether it arrived: open it again to settle that` } });
    }
    const event = { ...body, at: this.now().toISOString() } as NewEvent;
    const r = transition(state, event as OrchEvent);
    if (!r.ok) return this.reject({ taskId, state, body, error: r.error });
    const stored = await this.append({ taskId, event, next: r.state });
    if (r.state.status === 'done' && (await this.currentTask()) === taskId) await this.clearCurrent();
    return { ok: true, event: stored, state: r.state, next: nextAction(r.state) };
  }

  async reject({ taskId, state, body, error }: RejectArgs): Promise<DispatchResult> {
    if (state) await this.append({ taskId, event: { type: 'transition_rejected', event: body, code: error.code, error: error.message, at: this.now().toISOString() } });
    return { ok: false, error, state };
  }

  /** Appends an informational event. These never change state, so no transition runs. */
  async record(taskId: string, body: EventBody): Promise<OrchEvent> {
    if (!INFO_EVENTS.has(body.type)) throw new Error(`${body.type} is not informational; use dispatch()`);
    return this.locked(taskId, () => this.append({ taskId, event: { ...body, at: this.now().toISOString() } as NewEvent }));
  }

  /** Every task folder, newest first. A log that does not replay shows up as `corrupt` instead of hiding. */
  async list(): Promise<TaskEntry[]> {
    const dirs = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    const entries = await Promise.all(
      dirs.map(async (d): Promise<TaskEntry | null> => {
        if (!d.isDirectory() || !(await this.exists(d.name))) return null;
        try {
          return { taskId: d.name, state: await this.state(d.name) };
        } catch (e) {
          return { taskId: d.name, corrupt: true, error: (e as Error).message, at: await changedAt(path.join(this.dir(d.name), TASK_FILES.events)) };
        }
      })
    );
    return entries.filter((e): e is TaskEntry => e !== null).sort((a, b) => ((b.state && b.state.updatedAt) || b.at || '').localeCompare((a.state && a.state.updatedAt) || a.at || ''));
  }

  // ---------- which process runs a task ----------

  /**
   * Takes the task's run lease (`run.lease`: this process's pid, renewed while it runs), or says which other process
   * holds it: another VS Code window on this workspace runs the task, and running it here too would put two agents on
   * the same step in the same checkout. A lease whose process is gone, or that nobody renewed, is taken over.
   */
  async takeLease(taskId: string, onLost?: () => void): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; pid: number }> {
    const file = path.join(this.dir(taskId), LEASE_FILE);
    const mine = holderLine();
    for (;;) {
      try {
        await fs.promises.writeFile(file, mine, { flag: 'wx' });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        const here = leasesHere.get(file);
        if (here !== undefined) {
          if (here !== this) return { ok: false, pid: process.pid };
          // This service's own lease, left by a run of it: taken again.
          await fs.promises.rm(file, { force: true });
          continue;
        }
        const held = await readHolder(file);
        if (held === null) continue;
        const pid = liveHolder(held);
        if (pid !== null) return { ok: false, pid };
        // Stale or abandoned: taken over, unless another process took it over first.
        await removeIfHeld(file, held.text);
      }
    }
    leasesHere.set(file, this);
    // One check at a time, and none once the lease is lost or released: a slow read must not let two checks both
    // find the lease gone (told twice), nor one in flight at `release` take the file it removed for a loss.
    let checking = false;
    let over = false;
    const renew = setInterval(() => {
      if (checking || over) return;
      checking = true;
      void (async () => {
        try {
          if ((await fs.promises.readFile(file, 'utf8').catch(() => null)) !== mine) {
            if (over) return;
            over = true;
            clearInterval(renew);
            if (leasesHere.get(file) === this) leasesHere.delete(file);
            onLost?.();
            return;
          }
          if (over) return;
          const now = new Date();
          await fs.promises.utimes(file, now, now).catch(() => undefined);
        } finally {
          checking = false;
        }
      })();
    }, this.#leaseRenewMs);
    renew.unref();
    return {
      ok: true,
      release: async () => {
        over = true;
        clearInterval(renew);
        if (leasesHere.get(file) === this) leasesHere.delete(file);
        await removeIfHeld(file, mine).catch(() => undefined);
      },
    };
  }

  /** The pid of another process that runs this task now, or null. */
  runsElsewhere(taskId: string): Promise<number | null> {
    return otherHolder(path.join(this.dir(taskId), LEASE_FILE), this);
  }

  /** Tasks another process runs now. */
  async runningElsewhere(): Promise<string[]> {
    const dirs = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    const held = await Promise.all(dirs.filter((d) => d.isDirectory() && TASK_ID.test(d.name)).map(async (d) => ((await this.runsElsewhere(d.name)) !== null ? d.name : null)));
    return held.filter((id): id is string => id !== null);
  }

  async remove(taskId: string): Promise<void> {
    await fs.promises.rm(this.dir(taskId), { recursive: true, force: true });
    this.#forget(taskId);
    if ((await this.currentTask()) === null) await this.clearCurrent();
  }

  /** A write to a task whose folder is gone: deleted, or its project's tasks moved (another window's Move). */
  #gone(taskId: string): EngineError {
    this.#onGone?.(taskId);
    return new EngineError('state_moved', `${taskId} is no longer in ${this.root}: the task was deleted, or this project's tasks moved`);
  }

  /** Artifact paths are relative to the task folder and may not leave it. */
  artifactFile(taskId: string, rel: string): string {
    const dir = this.dir(taskId);
    const abs = path.resolve(dir, rel);
    if (abs !== dir && !abs.startsWith(dir + path.sep)) throw new Error(`artifact path "${rel}" leaves the task folder`);
    return abs;
  }

  async writeArtifact(taskId: string, rel: string, content: string): Promise<string> {
    const abs = this.artifactFile(taskId, rel);
    // Below a task folder that is there: a diff opened in a window that has not followed a Move does not make it again.
    if (!(await this.exists(taskId))) throw this.#gone(taskId);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, content);
    return abs;
  }

  async readArtifact(taskId: string, rel: string): Promise<string> {
    try {
      return await fs.promises.readFile(this.artifactFile(taskId, rel), 'utf8');
    } catch {
      return '';
    }
  }

  /** Every file in the task folder except the log and lock, relative paths. */
  async files(taskId: string): Promise<{ path: string; size: number; mtime: number }[]> {
    const dir = this.dir(taskId);
    const out: { path: string; size: number; mtime: number }[] = [];
    const walk = async (d: string): Promise<void> => {
      const entries = await fs.promises.readdir(d, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const abs = path.join(d, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'transcripts') await walk(abs);
        } else if (![LOCK_FILE, LEASE_FILE, TASK_FILES.events].includes(e.name)) {
          const st = await fs.promises.stat(abs).catch(() => null);
          if (st) out.push({ path: path.relative(dir, abs).split(path.sep).join('/'), size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    await walk(dir);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  // ---------- agent transcripts (this extension's addition: live output survives a reload) ----------

  transcriptFile(taskId: string, key: string): string {
    return this.artifactFile(taskId, `transcripts/${key}.ndjson`);
  }

  /**
   * Queues a transcript line. Lines of one tick go out in one asynchronous append, so a streaming agent never blocks
   * the extension host with a write per message. `flushTranscripts` waits for them.
   */
  appendTranscript({ taskId, key, item }: AppendTranscriptArgs): void {
    const file = this.transcriptFile(taskId, key);
    const lines = this.queued.get(file);
    if (lines) {
      lines.push(`${JSON.stringify(item)}\n`);
      // Lines put back by a write that failed wait for a writer: this is the next attempt.
      if (this.#failedWrites.delete(file)) void this.#inTurn(file, () => this.writeQueued(file));
      return;
    }
    this.queued.set(file, [`${JSON.stringify(item)}\n`]);
    void this.#inTurn(file, () => this.writeQueued(file));
  }

  /** Runs `job` on a transcript file after what is in flight on it, before what comes later. */
  #inTurn<T>(file: string, job: () => Promise<T>): Promise<T> {
    const run = (this.writes.get(file) ?? Promise.resolve()).then(job);
    const done = run.then(
      () => undefined,
      () => undefined
    );
    this.writes.set(file, done);
    void done.then(() => {
      if (this.writes.get(file) === done) this.writes.delete(file);
    });
    return run;
  }

  /** The transcript files whose last write failed, with their lines back in `queued`. */
  readonly #failedWrites = new Set<string>();

  private async writeQueued(file: string): Promise<void> {
    const lines = this.queued.get(file) || [];
    this.queued.delete(file);
    this.#failedWrites.delete(file);
    try {
      // Only inside a task folder that still exists: a deleted task does not come back as a folder of transcripts.
      await fs.promises.mkdir(path.dirname(file)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
      });
      await fs.promises.appendFile(file, lines.join(''));
    } catch (e) {
      // The task was deleted meanwhile: its transcript goes with it.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      // Anything else (a full disk, a permission): the lines go back in front of what came meanwhile, and the next one tries again.
      this.queued.set(file, [...lines, ...(this.queued.get(file) ?? [])]);
      this.#failedWrites.add(file);
      this.#log('warn', `a transcript could not be written (${(e as Error).message}); its lines wait for the next try`);
    }
  }

  /** Resolves when every queued transcript line is on disk. */
  async flushTranscripts(): Promise<void> {
    while (this.writes.size) await Promise.all([...this.writes.values()]);
  }

  /**
   * The transcript: what is on disk and what is queued for it. The read takes its turn among the file's writes, so no
   * write moves lines from the queue into the file while it reads: a streaming agent never keeps it reading again.
   */
  async readTranscript({ taskId, key, limit = 1500 }: ReadTranscriptArgs): Promise<TranscriptItem[]> {
    const file = this.transcriptFile(taskId, key);
    const text = await this.#inTurn(file, async () => (await readTail(file, limit + 1)) + (this.queued.get(file) || []).join(''));
    const items: TranscriptItem[] = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      let item: TranscriptItem | null;
      try {
        item = transcriptItem(JSON.parse(line));
      } catch {
        continue; // a torn line
      }
      // One that is no item (a hand edit, a line of another format) is left out: what reads it relies on its fields.
      if (item) items.push(item);
    }
    return items.length > limit ? items.slice(-limit) : items;
  }
}

const isText = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const GATE_STATUSES: ReadonlySet<unknown> = new Set(['pass', 'fail', 'skipped']);

/** A transcript line as it was written: by its type, with the fields that type has. Null for anything else. */
function transcriptItem(v: unknown): TranscriptItem | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (r.t !== undefined && !isCount(r.t)) return null;
  const item = r as unknown as TranscriptItem;
  switch (r.type) {
    case 'prompt':
    case 'text':
    case 'text_delta':
      return isText(r.text) ? item : null;
    case 'thinking':
      return item;
    case 'tool_use':
      return isText(r.id) && isText(r.name) ? item : null;
    case 'tool_result':
      return isText(r.id) && typeof r.isError === 'boolean' && isText(r.text) ? item : null;
    case 'blocked':
      return isText(r.tool) && isText(r.reason) ? item : null;
    case 'user':
      return isText(r.text) && (r.from === undefined || isText(r.from)) ? item : null;
    case 'gates':
      return GATE_STATUSES.has(r.status) && isCount(r.attempt) && isText(r.summary) && (r.results === undefined || Array.isArray(r.results)) ? item : null;
    case 'turn_end':
      return typeof r.ok === 'boolean' && isCount(r.costUsd) && isCount(r.turns) ? item : null;
    case 'usage':
      return (r.model === undefined || isText(r.model)) && (r.effort === undefined || r.effort === null || isText(r.effort)) && isCount(r.ctxTokens) && isCount(r.tokens) && isCount(r.costUsd) ? item : null;
    default:
      return null;
  }
}

export type { DispatchResult, StartRequest, TranscriptItem };
/** When a file last changed, as an ISO time; the epoch when it is gone. */
const changedAt = (file: string): Promise<string> =>
  fs.promises.stat(file).then(
    (st) => st.mtime.toISOString(),
    () => new Date(0).toISOString()
  );

/**
 * The last `lines` lines of a file, read from its end in chunks: a long agent's transcript runs to megabytes, and a
 * step shows its tail. '' when there is no file yet.
 */
async function readTail(file: string, lines: number): Promise<string> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch {
    return '';
  }
  try {
    const { size } = await handle.stat();
    const chunks: Buffer[] = [];
    let newlines = 0;
    let pos = size;
    while (pos > 0 && newlines <= lines) {
      const len = Math.min(TAIL_CHUNK, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, pos);
      chunks.unshift(buf);
      for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, i + 1)) newlines++;
    }
    const all = Buffer.concat(chunks);
    // Started mid-file: from the first whole line on, which also never cuts a character in two.
    return all.subarray(pos > 0 ? all.indexOf(0x0a) + 1 : 0).toString('utf8');
  } finally {
    await handle.close();
  }
}
const TAIL_CHUNK = 256 * 1024;

/** Size and mtime of a file, or '' when it is gone: enough to tell whether it changed since. */
/** A task's state as read from its log, by the log's signature; its events, and the bytes they were read from, while they are kept. */
interface CacheEntry {
  sig: string;
  state: TaskState;
  events?: OrchEvent[] | undefined;
  bytes?: number | undefined;
}

/** The log's size, from its signature. */
const sizeOf = (sig: string): number => Number(sig.split(':')[0]);

const signatureAsync = (file: string): Promise<string> =>
  fs.promises.stat(file).then(
    (st) => `${st.size}:${st.mtimeMs}`,
    () => ''
  );

export { withLock, startMoving, EventStore, TaskService, LEASE_FILE, LOCK_FILE };
