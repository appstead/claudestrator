// Earlier versions of a config.yaml, kept as the dashboard changes it: before a change, the file as it was is copied
// into a folder of snapshots, at most once every 15 minutes and never twice the same, the newest 48 kept. A burst of
// edits cannot rotate the older ones away, and a change you regret an hour later still has the version before it.
import * as fs from 'fs';
import * as path from 'path';
import { writeReplacing } from './files';
import type { ConfigSnapshot as Snapshot } from './wire';

/** Snapshots kept per config, and how far apart they are at least. */
const KEEP = 48;
const EVERY_MS = 15 * 60000;

/** `config-20261130T100000123Z.yaml`: when it was taken, in UTC, sortable by name. */
const NAME = /^config-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z\.yaml$/;

const nameAt = (d: Date): string => `config-${d.toISOString().replace(/[-:.]/g, '')}.yaml`;

/** When a snapshot's name says it was taken, or null for a name that is not a snapshot's. */
function snapshotTime(name: string): string | null {
  const m = name.match(NAME);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z` : null;
}

/** The snapshots in a folder, newest first; none when it is not there. */
async function listSnapshots(dir: string): Promise<Snapshot[]> {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  return names
    .flatMap((name) => {
      const at = snapshotTime(name);
      return at ? [{ name, at }] : [];
    })
    .sort((x, y) => y.name.localeCompare(x.name));
}

/** A snapshot's text, by its name; a name that is not one of the folder's snapshots is refused. */
async function readSnapshot(dir: string, name: string): Promise<string> {
  if (!snapshotTime(name)) throw new Error(`${name} is not a config snapshot`);
  return fs.promises.readFile(path.join(dir, name), 'utf8');
}

interface SnapshotArgs {
  /** The config about to be written. */
  file: string;
  /** Its snapshots' folder. */
  dir: string;
  now: Date;
  keep?: number;
  everyMs?: number;
}

/**
 * Copies `file` as it is now into `dir`, unless the newest snapshot is younger than `everyMs` or holds the same text,
 * then keeps the newest `keep`. Returns the snapshot taken, or null. The folder ignores itself in git: the project's
 * may still sit in its workspace's `.orch/`, the user's in a dotfiles repo.
 */
async function snapshotBefore({ file, dir, now, keep = KEEP, everyMs = EVERY_MS }: SnapshotArgs): Promise<Snapshot | null> {
  const text = await fs.promises.readFile(file, 'utf8').catch(() => null);
  if (text === null) return null;
  const [newest] = await listSnapshots(dir);
  if (newest) {
    if (now.getTime() - new Date(newest.at).getTime() < everyMs) return null;
    if ((await readSnapshot(dir, newest.name).catch(() => null)) === text) return null;
  }
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'EEXIST') throw e;
  });
  const taken = { name: nameAt(now), at: now.toISOString() };
  // A link planted under the name is replaced, never followed.
  await writeReplacing(path.join(dir, taken.name), text);
  for (const old of (await listSnapshots(dir)).slice(keep)) await fs.promises.rm(path.join(dir, old.name), { force: true });
  return taken;
}

export { listSnapshots, readSnapshot, snapshotBefore, snapshotTime };
