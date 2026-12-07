// A task on its way to another machine. What the sending side writes into the archive, and what the receiving side
// reads before it trusts anything in it: the manifest. It comes from another machine, so it is narrowed here once (a
// path that leaves the task's folder, a repo or branch name git or the file system would take differently, a hash that
// is not one) and the rest of the handoff works with what passed.
import * as crypto from 'crypto';
import * as fs from 'fs';
import { BRANCH_PATTERN, REPO_NAME, TASK_ID } from './protocol';
import { TASK_FILES } from './machine';
import type { PathMove } from './types';

/** Where the manifest is in the archive. */
export const MANIFEST_FILE = 'manifest.json';

/** A handoff's id: random, and not guessed from anything. */
export const newHandoffId = (): string => crypto.randomBytes(16).toString('hex');

/** The manifest this build writes and reads. A reader of another version refuses, it does not guess. */
export const HANDOFF_VERSION = 1;

/** A file of the archive: its path below the archive's root, its size and the SHA-256 of its bytes. */
export interface HandoffFile {
  path: string;
  size: number;
  sha256: string;
}

/** One repo of the task: its branch as a bundle (the commits from `base`, the commit it started from, to `head`), a file of the archive. */
export interface HandoffRepo {
  name: string;
  branch: string;
  base: string;
  head: string;
  bundle: string;
}

/** Where the task's folders were on the sending machine (its state folder, whose `worktrees` hold the worktrees, and the workspace): the receiving one maps the paths its events name to its own. */
export interface HandoffOrigin {
  machine: string;
  root: string;
  /** The workspace folder: where a task in branch mode works, and an agent's `cwd` is. */
  workspace: string;
}

export interface HandoffManifest {
  version: typeof HANDOFF_VERSION;
  /** One per handoff: a second try of it is the same handoff, an archive of another one for the same task is not. */
  handoffId: string;
  taskId: string;
  createdAt: string;
  from: HandoffOrigin;
  /** Every file of the archive but the manifest, the task's event log among them. */
  files: HandoffFile[];
  repos: HandoffRepo[];
  /** Per repo (also one with no work to carry), the names (never the contents) of the ignored files its checkout holds, so you know what to set up there. */
  ignored: { repo: string; paths: string[] }[];
}

export type ManifestParse = { ok: true; manifest: HandoffManifest } | { ok: false; error: string };

export const HANDOFF_ID = /^[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** A git object name: SHA-1, or SHA-256 in a repo that uses it. */
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MACHINE = /^[\w .-]{1,40}$/;
const MAX_PATH = 1024;

/** Whether a path of the archive stays below its root: relative, with no empty, `.` or `..` part, no drive or separator of another system. */
export function insideArchive(p: string): boolean {
  if (p === '' || p.length > MAX_PATH || p.includes('\0') || p.includes('\\') || p.startsWith('/')) return false;
  return p.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !part.includes(':'));
}

/** The manifest as it is written into the archive. */
export const formatManifest = (m: HandoffManifest): string => `${JSON.stringify(m, null, 2)}\n`;

/** What a field must be, besides text: its pattern, and what to call it when it is not one. */
interface Shape {
  where: string;
  re?: RegExp;
  hint?: string;
}

class Bad extends Error {}
const bad = (message: string): never => {
  throw new Bad(message);
};

const object = (v: unknown, where: string): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${where} is not an object`));
const list = (v: unknown, where: string): unknown[] => (Array.isArray(v) ? v : bad(`${where} is not a list`));

function str(o: Record<string, unknown>, key: string, { where, re, hint }: Shape): string {
  const v = o[key];
  if (typeof v !== 'string' || v === '') return bad(`${where}: ${key} is missing`);
  if (re && !re.test(v)) return bad(`${where}: ${key} is not ${hint ?? 'valid'}`);
  return v;
}

function archivePath(o: Record<string, unknown>, key: string, where: string): string {
  const p = str(o, key, { where });
  return insideArchive(p) ? p : bad(`${where}: ${key} leaves the archive`);
}

function narrow(raw: unknown): HandoffManifest {
  const o = object(raw, 'the manifest');
  if (o.version !== HANDOFF_VERSION) bad(`the manifest is version ${String(o.version)}; this build reads version ${HANDOFF_VERSION}`);
  const handoffId = str(o, 'handoffId', { where: 'manifest', re: HANDOFF_ID, hint: '32 hex digits' });
  const taskId = str(o, 'taskId', { where: 'manifest', re: TASK_ID, hint: 'a task id' });
  const createdAt = str(o, 'createdAt', { where: 'manifest' });
  if (Number.isNaN(Date.parse(createdAt))) bad('manifest: createdAt is not a time');

  const from = object(o.from, 'from');
  const origin: HandoffOrigin = {
    machine: str(from, 'machine', { where: 'from', re: MACHINE, hint: 'a machine name' }),
    root: str(from, 'root', { where: 'from' }),
    workspace: str(from, 'workspace', { where: 'from' }),
  };

  const files: HandoffFile[] = list(o.files, 'files').map((f, i) => {
    const where = `files[${i}]`;
    const e = object(f, where);
    const size = e.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) bad(`${where}: size is not a number of bytes`);
    return { path: archivePath(e, 'path', where), size: size as number, sha256: str(e, 'sha256', { where, re: SHA256, hint: 'a SHA-256' }) };
  });
  const paths = new Set<string>();
  for (const f of files) {
    if (paths.has(f.path)) bad(`files: ${f.path} is listed twice`);
    paths.add(f.path);
  }
  if (!paths.has(TASK_FILES.events)) bad(`files: the task's event log (${TASK_FILES.events}) is not in the archive`);

  const repos: HandoffRepo[] = list(o.repos, 'repos').map((r, i) => {
    const where = `repos[${i}]`;
    const e = object(r, where);
    const bundle = archivePath(e, 'bundle', where);
    if (!paths.has(bundle)) bad(`${where}: its bundle ${bundle} is not in the archive`);
    return {
      name: str(e, 'name', { where, re: REPO_NAME, hint: 'a repo name' }),
      branch: str(e, 'branch', { where, re: BRANCH_PATTERN, hint: 'a branch name' }),
      base: str(e, 'base', { where, re: COMMIT, hint: 'a commit' }),
      head: str(e, 'head', { where, re: COMMIT, hint: 'a commit' }),
      bundle,
    };
  });
  const names = new Set<string>();
  for (const r of repos) {
    if (names.has(r.name)) bad(`repos: ${r.name} is listed twice`);
    names.add(r.name);
  }

  const ignored = list(o.ignored, 'ignored').map((x, i) => {
    const where = `ignored[${i}]`;
    const e = object(x, where);
    const repo = str(e, 'repo', { where, re: REPO_NAME, hint: 'a repo name' });
    const listed = list(e.paths, `${where}.paths`).map((p) => (typeof p === 'string' && p !== '' && !p.includes('\0') ? p : bad(`${where}: a path is not text`)));
    return { repo, paths: listed };
  });

  return { version: HANDOFF_VERSION, handoffId, taskId, createdAt, from: origin, files, repos, ignored };
}

/** The manifest from its text: narrowed, with what is wrong with it said when it is not right. Fields it does not know are dropped. */
export function parseManifest(source: string): ManifestParse {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return { ok: false, error: 'the manifest is not JSON' };
  }
  try {
    return { ok: true, manifest: narrow(raw) };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, error: e.message };
    throw e;
  }
}

const SEPARATOR_END = /[\\/]+$/;

/**
 * A path an event names (an agent's `cwd`, its transcript), as it is on this machine: each move in turn takes a path
 * below its `from` to the same place below its `to`, so a task that went through several machines reads right on each.
 */
export function mapPath(p: string, moves: readonly PathMove[]): string {
  let out = p;
  for (const move of moves) {
    const from = move.from.replace(SEPARATOR_END, '');
    const next = out[from.length];
    if (out === from || (out.startsWith(from) && (next === '/' || next === '\\'))) out = move.to.replace(SEPARATOR_END, '') + out.slice(from.length);
  }
  return out;
}

/** A file's size and the SHA-256 of its bytes, read as a stream. */
export async function describeFile(abs: string): Promise<{ size: number; sha256: string }> {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(abs)) {
    const bytes = chunk as Buffer;
    hash.update(bytes);
    size += bytes.length;
  }
  return { size, sha256: hash.digest('hex') };
}
