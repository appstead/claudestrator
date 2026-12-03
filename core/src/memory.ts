// The instruction files (CLAUDE.md) Claude Code reads from a session's folder and every folder above it. A step that
// works in a worktree in the work directory is not below the workspace, so it would miss the workspace's own: its
// prompt names them instead (prompt.ts).
import * as fs from 'fs';
import * as path from 'path';

import { within } from './config-util';

/** What Claude Code reads in each folder from the session's up: the shared file, its other place, the private one. */
const SHARED = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md')];
const PRIVATE = 'CLAUDE.local.md';

const isFile = (file: string): Promise<boolean> =>
  fs.promises.stat(file).then(
    (s) => s.isFile(),
    () => false,
  );

interface LeftBehindArgs {
  workspace: string;
  /** The session's folder. */
  cwd: string;
  /** The checkouts of the repos the step works in: their shared files are in the worktree too, as committed. */
  checkouts: readonly string[];
}

/**
 * The workspace's instruction files, and those of the folders above it, that a session in `cwd` does not read
 * itself, top folder first: none when `cwd` is in the workspace, where Claude Code finds them on its own.
 */
async function memoryLeftBehind({ workspace, cwd, checkouts }: LeftBehindArgs): Promise<string[]> {
  const ws = path.resolve(workspace);
  const here = path.resolve(cwd);
  if (within(here, ws)) return [];
  const repos = new Set(checkouts.map((c) => path.resolve(c)));
  const folders: string[] = [];
  for (let d = ws; ; d = path.dirname(d)) {
    // A folder above the session's is read anyway.
    if (!within(here, d)) folders.unshift(d);
    if (path.dirname(d) === d) break;
  }
  const files: string[] = [];
  for (const d of folders) {
    const names = repos.has(d) ? [PRIVATE] : [...SHARED, PRIVATE];
    for (const name of names) if (await isFile(path.join(d, name))) files.push(path.join(d, name));
  }
  return files;
}

export { memoryLeftBehind };
