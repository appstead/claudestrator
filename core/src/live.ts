// What the agents of the running tasks are doing now, held in memory only: each task's live line (one per member of a
// parallel group, shown together), each session's last sign of work, its cost and context so far, and how many of a
// task's sessions are in a turn. The log has what is recorded; this is what shows while it runs.
import type { Live, TranscriptItem, UsageItem } from './wire';

/** One session of a task, in the maps kept by task: a transcript key alone repeats across tasks. */
const watchKey = (taskId: string, key: string): string => `${taskId}/${key}`;

interface SetMemberArgs {
  taskId: string;
  member: string;
  live: Live | null;
}

interface TouchArgs {
  taskId: string;
  key: string;
  at?: number | undefined;
}

interface OutputArgs {
  taskId: string;
  key: string;
  item: TranscriptItem;
  at: number;
}

const WRITERS: ReadonlySet<string> = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/** The file a tool call writes, when it is one of the file tools. */
function writtenFile({ name, input }: Extract<TranscriptItem, { type: 'tool_use' }>): string | undefined {
  if (!WRITERS.has(name) || typeof input !== 'object' || input === null) return undefined;
  const { file_path: file, notebook_path: notebook } = input as Record<string, unknown>;
  return typeof file === 'string' ? file : typeof notebook === 'string' ? notebook : undefined;
}

class LiveTracker {
  /** Each task's live line, with when its step started (`since`). */
  readonly #lives = new Map<string, Live>();
  /** What each member of a task's parallel group is doing; the task shows them together. */
  readonly #members = new Map<string, Map<string, Live>>();
  /** When each session of a task (`watchKey`) last showed a sign of work: any output, a tool call, a question to you. */
  readonly #activity = new Map<string, number>();
  /** The cost so far of each session a task runs now, by its transcript key: recorded once the session ends. */
  readonly #cost = new Map<string, Map<string, number>>();
  /** The latest context usage each session of the task reported, by its transcript key. */
  readonly #usage = new Map<string, Map<string, UsageItem>>();
  /** The files each session of the task wrote, by its transcript key. */
  readonly #files = new Map<string, Map<string, Set<string>>>();
  /**
   * The agents working on a turn now, by task: their transcripts' keys (the members of a parallel group each have one).
   * Between turns (its checks run, its report is read) a message would set it working where nothing waits for it: its
   * edits would go unchecked into the next stage.
   */
  readonly #inTurn = new Map<string, Set<string>>();
  readonly #onLive: (taskId: string, live: Live | null) => void;

  constructor(onLive: (taskId: string, live: Live | null) => void) {
    this.#onLive = onLive;
  }

  get(taskId: string): Live | null {
    return this.#lives.get(taskId) || null;
  }

  /** The live line of one member of a task's parallel group, or null. */
  member(taskId: string, member: string): Live | null {
    return this.#members.get(taskId)?.get(member) ?? null;
  }

  /** Whether the task runs a parallel group with this member working now. */
  hasMember(taskId: string, member: string): boolean {
    return this.#members.get(taskId)?.has(member) ?? false;
  }

  set(taskId: string, live: Live | null): void {
    // The clock runs per step: gates, report fixes and permission prompts of the same step keep it going.
    const prev = this.#lives.get(taskId);
    const same = live && prev && (live.key ? prev.key === live.key : prev.phase === live.phase);
    if (live) this.#lives.set(taskId, { ...live, since: same && prev ? prev.since : Date.now() });
    else this.#lives.delete(taskId);
    this.#onLive(taskId, this.#lives.get(taskId) || null);
  }

  setMember({ taskId, member, live }: SetMemberArgs): void {
    const all = this.#members.get(taskId) ?? new Map<string, Live>();
    if (live) all.set(member, live);
    else all.delete(member);
    if (all.size) this.#members.set(taskId, all);
    else this.#members.delete(taskId);
    const lives = [...all.values()];
    if (!lives.length) return this.set(taskId, null);
    // One left: its own words; several: each one's, the first's step and output followed.
    this.set(taskId, lives.length === 1 ? lives[0]! : { ...lives[0]!, text: lives.map((l) => l.text).join(' · ') });
  }

  /** A sign of work of one session of the task. */
  touch({ taskId, key, at = Date.now() }: TouchArgs): void {
    this.#activity.set(watchKey(taskId, key), at);
  }

  /** When the session last showed a sign of work, or undefined before its first. */
  lastActivity(taskId: string, key: string): number | undefined {
    return this.#activity.get(watchKey(taskId, key));
  }

  /** A transcript item of one of the task's sessions: a sign of work, and its usage or its turn's cost. */
  output({ taskId, key, item, at }: OutputArgs): void {
    this.touch({ taskId, key, at });
    if (item.type === 'usage') this.#usage.set(taskId, new Map(this.#usage.get(taskId)).set(key, { ...item, t: at }));
    const file = item.type === 'tool_use' ? writtenFile(item) : undefined;
    if (file) {
      const all = this.#files.get(taskId) ?? new Map<string, Set<string>>();
      this.#files.set(taskId, all.set(key, new Set(all.get(key)).add(file)));
    }
    if (item.type === 'turn_end') this.#cost.set(taskId, new Map(this.#cost.get(taskId)).set(key, (item.costUsd as number | undefined) || 0));
  }

  /** How many files each session the task runs now has written, by its transcript key. */
  files(taskId: string): Record<string, number> {
    return Object.fromEntries([...(this.#files.get(taskId) ?? [])].map(([key, files]) => [key, files.size]));
  }

  /** What the task's sessions running now have cost so far. */
  cost(taskId: string): number {
    return [...(this.#cost.get(taskId)?.values() ?? [])].reduce((a, b) => a + b, 0);
  }

  /** The latest context usage of each session the task runs now, by its transcript key. */
  usage(taskId: string): Record<string, UsageItem> {
    return Object.fromEntries(this.#usage.get(taskId) ?? []);
  }

  turnStarted(taskId: string, key: string): void {
    this.#inTurn.set(taskId, new Set(this.#inTurn.get(taskId)).add(key));
  }

  turnEnded(taskId: string, key: string): void {
    const left = new Set(this.#inTurn.get(taskId));
    left.delete(key);
    if (left.size) this.#inTurn.set(taskId, left);
    else this.#inTurn.delete(taskId);
  }

  /** The agents of the task working on a turn now, by their transcripts' keys. */
  inTurn(taskId: string): string[] {
    return [...(this.#inTurn.get(taskId) ?? [])];
  }

  /** How long the agents of a task in a turn now have shown no sign of work (ms): the liveliest of them counts. */
  quietFor(taskId: string, now = Date.now()): number | null {
    if (!this.#inTurn.has(taskId)) return null;
    let last = 0;
    for (const [key, at] of this.#activity) if (key.startsWith(`${taskId}/`) && at > last) last = at;
    return last ? Math.max(0, now - last) : null;
  }

  /**
   * Forgets what a session that ended (transcript `key`) showed while it ran: its cost (its `agent_stopped` has it now),
   * its signs of work, its context usage. The other sessions of the task keep theirs.
   */
  sessionEnded(taskId: string, key: string): void {
    const costs = new Map(this.#cost.get(taskId));
    costs.delete(key);
    if (costs.size) this.#cost.set(taskId, costs);
    else this.#cost.delete(taskId);
    for (const held of [this.#usage, this.#files]) {
      const of = held.get(taskId);
      of?.delete(key);
      if (of && !of.size) held.delete(taskId);
    }
    this.#activity.delete(watchKey(taskId, key));
  }

  /** Whether anything of the task's sessions is still held: none once every one of them ended. */
  holds(taskId: string): boolean {
    return this.#cost.has(taskId) || this.#usage.has(taskId) || this.#files.has(taskId) || [...this.#activity.keys()].some((k) => k.startsWith(`${taskId}/`));
  }
}

export { LiveTracker };
