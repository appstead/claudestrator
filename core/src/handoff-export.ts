// A task made ready to go to another machine: the archive the receiving side reads (see handoff.ts), written into a
// folder that did not exist. The task's folder as it is under its lock, a bundle of each repo's branch (the work not
// committed yet saved first as a commit of its own), and the manifest that says what is in it and the SHA-256 of each
// file. Nothing leaves this machine here, and no repo is published to: the folder is sent as it is, by the next step.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { GitRepo, SLOW_GIT_MS, type TaskRepo } from './git';
import { exists } from './files';
import { checkSource, type HandoffBlock } from './handoff-check';
import { HANDOFF_VERSION, MANIFEST_FILE, formatManifest, parseManifest, type HandoffFile, type HandoffManifest, type HandoffRepo } from './handoff';
import { LEASE_FILE, LOCK_FILE } from './store';
import type { StateLayout } from './state';
import type { TaskState } from './types';

/** The part of the task store the export reads: where a task's folder is, and its log to itself while it is copied. */
export interface TaskFolder {
  dir(taskId: string): string;
  locked<T>(taskId: string, fn: () => Promise<T>): Promise<T>;
}

export interface ExportArgs {
  state: TaskState;
  /** The task's repos as `taskRepos` places them. */
  repos: readonly TaskRepo[];
  tasks: TaskFolder;
  layout: Pick<StateLayout, 'root'>;
  /** The workspace folder of the project. */
  workspace: string;
  /** This machine as the dashboard names it: where the task came from. */
  machine: string;
  handoffId: string;
  /** The folder the archive is written to: it must not be there. */
  out: string;
  now?: () => Date;
}

export type ExportResult =
  | { ok: true; manifest: HandoffManifest; /** The repos whose unsaved work was committed to go along. */ saved: string[] }
  | { ok: false; blocks: HandoffBlock[] };

/** The task folder's files that stay: a lock or a lease belongs to the machine that holds it. */
const STAYS = new Set([LOCK_FILE, LEASE_FILE]);

/**
 * Copies the task's folder into `to`, as relative paths. Only regular files: a link in it could lead the copy anywhere,
 * and what is not a file (a socket, a device) is not the task's.
 */
async function copyTask({ from, to }: { from: string; to: string }): Promise<string[]> {
  const copied: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const e of await fs.promises.readdir(path.join(from, rel), { withFileTypes: true })) {
      const next = rel === '' ? e.name : `${rel}/${e.name}`;
      if (rel === '' && STAYS.has(e.name)) continue;
      if (e.isDirectory()) {
        await fs.promises.mkdir(path.join(to, next), { recursive: true });
        await walk(next);
      } else if (e.isFile()) {
        await fs.promises.copyFile(path.join(from, next), path.join(to, next));
        copied.push(next);
      }
    }
  };
  await walk('');
  return copied;
}

async function describeFile(abs: string): Promise<{ size: number; sha256: string }> {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(abs)) {
    const bytes = chunk as Buffer;
    hash.update(bytes);
    size += bytes.length;
  }
  return { size, sha256: hash.digest('hex') };
}

/** Commits what the task's branch has not committed, as it stands: no hook of the repo runs, and no signature is asked for. True when something was committed. */
async function saveUnsaved({ git, repo, taskId }: { git: GitRepo; repo: string; taskId: string }): Promise<boolean> {
  await git.removeWriteStaging();
  const added = await git.addAll();
  if (added.code !== 0) throw new Error(`${repo}: git add failed: ${added.stderr.trim()}`);
  // Nothing staged (a change to a submodule's pointer, which stays as the branch has it): nothing to save.
  if ((await git.git('diff', '--cached', '--quiet')).code === 0) return false;
  const c = await git.git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `wip: the unsaved work of ${taskId}, saved to hand the task to another machine`);
  if (c.code !== 0) throw new Error(`${repo}: the unsaved work could not be committed: ${c.stderr.trim() || c.stdout.trim()}`);
  return true;
}

/** Writes the archive of a stopped task into `out`, or says what stands in the way and writes nothing. */
export async function exportTask({ state, repos, tasks, layout, workspace, machine, handoffId, out, now = () => new Date() }: ExportArgs): Promise<ExportResult> {
  const source = await checkSource({ state, repos });
  if (source.blocks.length) return { ok: false, blocks: source.blocks };
  if (await exists(out)) throw new Error(`${out} is there already`);
  await fs.promises.mkdir(path.join(out, 'repos'), { recursive: true });
  try {
    const saved: string[] = [];
    const carried: HandoffRepo[] = [];
    for (const r of source.repos) {
      const git = new GitRepo(r.dir);
      if (r.unsaved.length && (await saveUnsaved({ git, repo: r.repo, taskId: state.taskId }))) saved.push(r.repo);
      const head = (await git.git('rev-parse', `refs/heads/${r.branch}`)).stdout.trim();
      // A branch that has not moved from where it started carries nothing: the receiver makes it from its own base.
      if ((await git.git('rev-list', '--count', `${r.baseCommit}..${head}`)).stdout.trim() === '0') continue;
      const bundle = `repos/${r.repo}.bundle`;
      const made = await git.gitWith({ timeoutMs: SLOW_GIT_MS }, 'bundle', 'create', path.join(out, bundle), `refs/heads/${r.branch}`, `^${r.baseCommit}`);
      if (made.code !== 0) throw new Error(`${r.repo}: the branch could not be bundled: ${made.stderr.trim()}`);
      carried.push({ name: r.repo, branch: r.branch, base: r.baseCommit, head, bundle });
    }

    const copied = await tasks.locked(state.taskId, () => copyTask({ from: tasks.dir(state.taskId), to: out }));
    const files: HandoffFile[] = [];
    for (const rel of [...copied, ...carried.map((c) => c.bundle)].sort()) files.push({ path: rel, ...(await describeFile(path.join(out, rel))) });

    const manifest: HandoffManifest = {
      version: HANDOFF_VERSION,
      handoffId,
      taskId: state.taskId,
      createdAt: now().toISOString(),
      from: { machine, root: layout.root, workspace },
      files,
      repos: carried,
      ignored: source.repos.filter((r) => r.ignored.length).map((r) => ({ repo: r.repo, paths: r.ignored })),
    };
    const text = formatManifest(manifest);
    // What this side writes the other side must take: a manifest it would refuse is a bug here, found before anything is sent.
    const back = parseManifest(text);
    if (!back.ok) throw new Error(`the manifest written is not one that can be read: ${back.error}`);
    await fs.promises.writeFile(path.join(out, MANIFEST_FILE), text);
    return { ok: true, manifest, saved };
  } catch (e) {
    await fs.promises.rm(out, { recursive: true, force: true });
    throw e;
  }
}
