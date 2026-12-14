// A task received from another machine: the archive the sender wrote (handoff-export.ts), read as what it is, a thing
// from outside. Every file is checked against the manifest before one is used; the branches are fetched from the
// bundles into refs of their own and looked at before any branch moves; the task's folder is built beside the others
// with the `received` event already in its log and put in place by one rename, so a task is never there half-received.
// Run again with the same archive after a crash or a lost reply, it finds the task there and says so.
import * as fs from 'fs';
import * as path from 'path';
import { GitRepo, SLOW_GIT_MS, repoCheckout } from './git';
import { checkDestination, type DestinationHere, type HandoffBlock } from './handoff-check';
import { HANDOFF_ID, MANIFEST_FILE, describeFile, parseManifest, type HandoffManifest } from './handoff';
import { TASK_ID } from './protocol';
import { replay, transition, TASK_FILES } from './machine';
import { EventStore, TaskService } from './store';
import { tryTake } from './file-lock';
import type { StateLayout } from './state';
import type { OrchEvent, PathMove, TaskState } from './types';

export interface ImportArgs {
  /** The folder the archive was unpacked to. */
  archive: string;
  layout: StateLayout;
  workspace: string;
  /** What this machine's checks read: its config's agents and repos, whether Claude Code is found. */
  here: Pick<DestinationHere, 'config' | 'claude' | 'signedIn'>;
  now?: () => Date;
}

export type ImportResult = { ok: true; taskId: string; handoffId: string; /** The task was received before: nothing was changed. */ already: boolean } | { ok: false; blocks: HandoffBlock[] };

const refuse = (code: HandoffBlock['code'], message: string, repo?: string): { ok: false; blocks: HandoffBlock[] } => ({ ok: false, blocks: [{ code, message, ...(repo && { repo }) }] });

/** The regular files of a folder, as relative paths; a link or anything else that is no file is said instead. */
async function filesOf(root: string): Promise<{ files: string[] } | { odd: string }> {
  const files: string[] = [];
  const walk = async (rel: string): Promise<string | null> => {
    for (const e of await fs.promises.readdir(path.join(root, rel), { withFileTypes: true })) {
      const next = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        const odd = await walk(next);
        if (odd) return odd;
      } else if (e.isFile()) files.push(next);
      else return next;
    }
    return null;
  };
  const odd = await walk('');
  return odd ? { odd } : { files };
}

interface Archive {
  manifest: HandoffManifest;
  /** The log's lines, as the sender wrote them. */
  lines: string[];
  state: TaskState;
}

/** The archive, with every file as the manifest says it is, and the log it holds replayed to a stopped task. */
async function readArchive(root: string): Promise<{ ok: true; archive: Archive } | { ok: false; blocks: HandoffBlock[] }> {
  const manifestText = await fs.promises.readFile(path.join(root, MANIFEST_FILE), 'utf8').catch(() => null);
  if (manifestText === null) return refuse('bad_archive', `the archive has no ${MANIFEST_FILE}`);
  const parsed = parseManifest(manifestText);
  if (!parsed.ok) return refuse('bad_archive', parsed.error);
  const { manifest } = parsed;

  const found = await filesOf(root);
  if ('odd' in found) return refuse('bad_archive', `${found.odd} in the archive is not a regular file`);
  const listed = new Set(manifest.files.map((f) => f.path));
  const extra = found.files.find((f) => f !== MANIFEST_FILE && !listed.has(f));
  if (extra) return refuse('bad_archive', `${extra} is in the archive and not in its manifest`);
  for (const f of manifest.files) {
    if (!found.files.includes(f.path)) return refuse('bad_archive', `${f.path} is in the manifest and not in the archive`);
    const actual = await describeFile(path.join(root, f.path));
    if (actual.size !== f.size || actual.sha256 !== f.sha256) return refuse('bad_archive', `${f.path} is not what the manifest says: it changed on the way`);
  }

  const logFile = path.join(root, TASK_FILES.events);
  let state: TaskState;
  try {
    state = replay((await new EventStore(logFile).readAll()).events);
  } catch (e) {
    return refuse('bad_archive', `the task's log does not replay: ${(e as Error).message}`);
  }
  if (state.taskId !== manifest.taskId) return refuse('bad_archive', `the log is of task ${state.taskId}, the manifest of ${manifest.taskId}`);
  if (state.status !== 'stopped' || state.handedOff) return refuse('bad_archive', `the task in the archive is not a stopped one that was handed over`);
  return { ok: true, archive: { manifest, lines: logLines(await fs.promises.readFile(logFile, 'utf8')), state } };
}

const logLines = (text: string): string[] => text.split('\n').filter((l) => l.trim() !== '');

const typeOf = (line: string): { type?: unknown; handoffId?: unknown } => {
  try {
    const e: unknown = JSON.parse(line);
    return typeof e === 'object' && e !== null ? (e as { type?: unknown; handoffId?: unknown }) : {};
  } catch {
    return {};
  }
};

/** A branch fetched out of a bundle, to a ref of its own: no branch of the repo moves before every one is looked at. */
const holdingRef = (handoffId: string, branch: string): string => `refs/handoff/${handoffId}/${branch}`;

/**
 * Brings each repo's branch from its bundle. Fetched first into holding refs; then, with nothing moved yet, each is
 * looked at: it is the commit the manifest says, a branch of that name here only goes forward and is not checked out
 * where it would move. Then the branches move. Problems are all said, and the holding refs are gone either way.
 */
async function bringBranches({ archive, workspace, config, root }: { archive: Archive; workspace: string; config: ImportArgs['here']['config']; root: string }): Promise<HandoffBlock[]> {
  const { manifest } = archive;
  const repos = manifest.repos.map((r) => ({ r, git: new GitRepo(repoCheckout({ workspace, config, name: r.name })), ref: holdingRef(manifest.handoffId, r.branch) }));
  const blocks: HandoffBlock[] = [];
  const moves: { name: string; branch: string; head: string; tip: string | null; git: GitRepo }[] = [];
  try {
    for (const { r, git, ref } of repos) {
      const bundle = path.join(root, r.bundle);
      const verified = await git.git('bundle', 'verify', bundle);
      if (verified.code !== 0) {
        blocks.push({ code: 'bad_archive', repo: r.name, message: `${r.name}: its bundle does not verify here: ${verified.stderr.trim()}` });
        continue;
      }
      const fetched = await git.gitWith({ timeoutMs: SLOW_GIT_MS }, 'fetch', '-q', bundle, `refs/heads/${r.branch}:${ref}`);
      if (fetched.code !== 0) {
        blocks.push({ code: 'bad_archive', repo: r.name, message: `${r.name}: its bundle could not be fetched: ${fetched.stderr.trim()}` });
        continue;
      }
      if ((await git.git('rev-parse', ref)).stdout.trim() !== r.head) {
        blocks.push({ code: 'bad_archive', repo: r.name, message: `${r.name}: its bundle holds ${r.branch} at another commit than the manifest says` });
        continue;
      }
      const tip = (await git.hasBranch(r.branch)) ? (await git.git('rev-parse', `refs/heads/${r.branch}`)).stdout.trim() : null;
      if (tip === r.head) continue;
      if (tip !== null) {
        if ((await git.git('merge-base', '--is-ancestor', tip, r.head)).code !== 0) {
          blocks.push({ code: 'branch_diverged', repo: r.name, message: `${r.name}: ${r.branch} here has commits that the branch from the other machine does not: put one of them aside, or merge, and hand it over again` });
          continue;
        }
        if ((await git.git('for-each-ref', '--format=%(worktreepath)', `refs/heads/${r.branch}`)).stdout.trim() !== '') {
          blocks.push({ code: 'branch_checked_out', repo: r.name, message: `${r.name}: ${r.branch} is checked out here and would move under it: switch to another branch there (git switch main) and try again` });
          continue;
        }
      }
      moves.push({ name: r.name, branch: r.branch, head: r.head, tip, git });
    }
    if (blocks.length === 0) {
      for (const m of moves) {
        const done = m.tip === null ? await m.git.git('branch', m.branch, m.head) : await m.git.git('update-ref', `refs/heads/${m.branch}`, m.head, m.tip);
        if (done.code !== 0) blocks.push({ code: 'bad_archive', repo: m.name, message: `${m.name}: ${m.branch} could not be moved: ${done.stderr.trim()}` });
      }
    }
  } finally {
    for (const { git, ref } of repos) await git.git('update-ref', '-d', ref);
  }
  return blocks;
}

/** Whether a line of the log at hand is the `received` of this handoff: the task came in already. */
const receivedIn = (lines: readonly string[], handoffId: string): boolean => lines.some((l) => typeOf(l).type === 'received' && typeOf(l).handoffId === handoffId);

/**
 * A task this machine handed away comes back with the log it left, and more. What it holds of the log, up to the
 * `handed_off` that ended it here, must be the start of the one that comes back: a task whose log went another way
 * since would lose its events to the one that replaces it.
 */
function continuesOurs({ ours, incoming, handoffId }: { ours: readonly string[]; incoming: readonly string[]; handoffId: string }): boolean {
  const cut = ours.findIndex((l) => typeOf(l).type === 'handed_off' && typeOf(l).handoffId === handoffId);
  const before = cut < 0 ? ours : ours.slice(0, cut);
  return before.every((l, i) => incoming[i] === l);
}

/** The folders the task's events name, as they are here: where the sender's state folder and workspace were are where ours are. */
const movesTo = ({ manifest, layout, workspace }: { manifest: HandoffManifest; layout: StateLayout; workspace: string }): PathMove[] =>
  // The state folder first: it may lie below the workspace (`.orch`), and its paths move to its place, not the workspace's.
  [
    { from: manifest.from.root, to: layout.root },
    { from: manifest.from.workspace, to: workspace },
  ].filter((m) => m.from !== m.to);

/** Takes the task in from the unpacked archive, or says what stands in the way and changes nothing that matters. */
export async function importTask({ archive: root, layout, workspace, here, now = () => new Date() }: ImportArgs): Promise<ImportResult> {
  const read = await readArchive(root);
  if (!read.ok) return read;
  const { archive } = read;
  const { manifest, state } = archive;
  const taskId = manifest.taskId;

  const svc = new TaskService({ layout });
  const existing = await svc.current(taskId);
  const ours = existing ? logLines(await fs.promises.readFile(path.join(layout.tasks, taskId, TASK_FILES.events), 'utf8')) : [];
  if (existing && receivedIn(ours, manifest.handoffId)) return { ok: true, taskId, handoffId: manifest.handoffId, already: true };

  const blocks = await checkDestination({
    request: { taskId, agents: [...new Set(state.pipeline.stages.map((s) => s.agent))], repos: manifest.repos.map((r) => ({ name: r.name, baseCommit: r.base })) },
    here: { workspace, config: here.config, claude: here.claude, ...(here.signedIn !== undefined && { signedIn: here.signedIn }), existing },
  });
  if (existing?.handedOff && !continuesOurs({ ours, incoming: archive.lines, handoffId: existing.handedOff.handoffId })) {
    blocks.push({ code: 'journal_differs', message: `task ${taskId} here went on after it was handed away, and the log that comes back does not start with it: neither is dropped for the other` });
  }
  if (blocks.length) return { ok: false, blocks };

  const received = { type: 'received', handoffId: manifest.handoffId, from: manifest.from.machine, moves: movesTo({ manifest, layout, workspace }), at: now().toISOString() } as const;
  const next = transition(state, received as OrchEvent);
  if (!next.ok) return refuse('bad_archive', `the task cannot be received: ${next.error.message}`);

  const branches = await bringBranches({ archive, workspace, config: here.config, root });
  if (branches.length) return { ok: false, blocks: branches };

  await layout.ensure();
  const dest = path.join(layout.tasks, taskId);
  const staging = path.join(layout.tasks, `.incoming-${manifest.handoffId}`);
  await fs.promises.rm(staging, { recursive: true, force: true });
  await fs.promises.mkdir(staging, { recursive: true });
  // The bundles were the way the branches came: they are not part of the task, and a task handed on makes its own.
  const bundles = new Set(manifest.repos.map((r) => r.bundle));
  for (const f of manifest.files.filter((x) => !bundles.has(x.path))) {
    await fs.promises.mkdir(path.dirname(path.join(staging, f.path)), { recursive: true });
    await fs.promises.copyFile(path.join(root, f.path), path.join(staging, f.path));
  }
  await new EventStore(path.join(staging, TASK_FILES.events)).append(received);

  // The one place the sender's giving up and this import meet: whoever claims the handoff first decides it.
  const decided = decidedFile(layout, manifest.handoffId);
  if (!(await claim(decided, 'import'))) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    return refuse('cancelled', 'this handoff was given up (by the sender, or an earlier try of it died at its last step): nothing was received, and the task is to be handed over again');
  }
  try {
    if (existing) {
      const replaced = path.join(layout.tasks, `.replaced-${manifest.handoffId}`);
      await fs.promises.rm(replaced, { recursive: true, force: true });
      await fs.promises.rename(dest, replaced);
      await fs.promises.rename(staging, dest);
      await fs.promises.rm(replaced, { recursive: true, force: true });
    } else {
      await fs.promises.rename(staging, dest);
    }
  } finally {
    await fs.promises.rm(decided, { force: true });
  }
  return { ok: true, taskId, handoffId: manifest.handoffId, already: false };
}

const decidedFile = (layout: StateLayout, handoffId: string): string => path.join(layout.tasks, `.decided-${handoffId}`);

/**
 * Claims a handoff for `who`: true for the first to ask, false for any after (the file is made only if it is not
 * there). It appears with its text, so the other side never reads an empty claim and takes it for neither.
 */
function claim(file: string, who: 'import' | 'cancel'): Promise<boolean> {
  return tryTake(file, who);
}

/** Whether this handoff of the task came in here already: its log says so. Reads only; settles nothing. */
export async function receivedHere({ layout, taskId, handoffId }: { layout: StateLayout; taskId: string; handoffId: string }): Promise<boolean> {
  if (!TASK_ID.test(taskId) || !HANDOFF_ID.test(handoffId)) return false;
  return receivedIn(logLines(await fs.promises.readFile(path.join(layout.tasks, taskId, TASK_FILES.events), 'utf8').catch(() => '')), handoffId);
}

export interface SettleArgs {
  layout: StateLayout;
  taskId: string;
  handoffId: string;
  /** How long an import that has claimed the handoff is given to put the task in place, which takes it a rename. */
  commitWaitMs?: number;
}

/**
 * The sender never heard how an import ended (the link dropped) and has to know: whether the task came in, with any
 * import of it that has not got that far stopped for good. The task is in, or the sender's claim keeps it out, or an
 * import that claimed it first is given a moment to finish; one that does not has died, and its leavings go.
 */
export async function settleImport({ layout, taskId, handoffId, commitWaitMs = 3000 }: SettleArgs): Promise<{ received: boolean }> {
  if (!TASK_ID.test(taskId) || !HANDOFF_ID.test(handoffId)) throw new Error('a task id and a handoff id are what settle takes');
  const staging = path.join(layout.tasks, `.incoming-${handoffId}`);
  const came = async (): Promise<boolean> => receivedIn(logLines(await fs.promises.readFile(path.join(layout.tasks, taskId, TASK_FILES.events), 'utf8').catch(() => '')), handoffId);
  if (await came()) return { received: true };
  await fs.promises.mkdir(layout.tasks, { recursive: true });
  const decided = decidedFile(layout, handoffId);
  if (await claim(decided, 'cancel')) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    return { received: false };
  }
  if ((await fs.promises.readFile(decided, 'utf8').catch(() => '')).trim() === 'import') {
    for (const until = Date.now() + commitWaitMs; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
      if (await came()) return { received: true };
    }
    // It claimed the handoff and never put the task in place: it died there.
    await fs.promises.rm(decided, { force: true });
    await claim(decided, 'cancel');
  }
  await fs.promises.rm(staging, { recursive: true, force: true });
  return { received: await came() };
}
