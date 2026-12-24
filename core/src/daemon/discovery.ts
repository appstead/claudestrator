// Where the background engine of a workspace is found: its folder in your home (one per workspace folder and build),
// the socket it listens on, the token a client proves itself with, and `engine.json`, which says it is up. A record
// whose process is gone, or whose socket takes no connection, is stale: as if no engine ran.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { writeAtomic } from '../files';
import { readHolder, removeIfHeld, tryTake } from '../file-lock';

export interface DaemonPaths {
  /** This engine's folder (0700): its record, token, log and settings. */
  dir: string;
  /** Where its socket is: in `dir`, or (a path too long for a socket) in a folder of yours in the temp folder; a named pipe on Windows. */
  socket: string;
  info: string;
  token: string;
  log: string;
  /** Held (its pid) by the engine of this folder from its start to its exit: two windows that start one at once get one. */
  lock: string;
  /** The settings it last got from a window, without secrets: what it starts with before one says hello. */
  settings: string;
}

/** What `engine.json` says. */
export interface DaemonInfo {
  pid: number;
  socket: string;
  protocol: number;
  version: string;
  startedAt: string;
}

/** The longest socket path the platform takes (macOS: 104 bytes with the terminating zero), with a little room. */
const SOCKET_PATH_MAX = 100;
/** The engines' folder, under your home: no agent or check reads it (settings.ts). */
export const ENGINES_DIR = '.claudestrator/engines';

/** A workspace folder's key: the start of its real path's hash. Its engines' folders begin with it. */
export const workspaceKey = (realWorkspace: string): string => crypto.createHash('sha256').update(realWorkspace).digest('hex').slice(0, 12);

const safe = (version: string): string => version.replace(/[^\w.-]/g, '_');

/** The engines' folder in your home. */
export const enginesDir = (home: string): string => path.join(home, ...ENGINES_DIR.split('/'));

/**
 * Whose engine it is: VS Code's and a JetBrains IDE's run apart on one folder (their lease keeps a task in one). The
 * desktop app's is the app itself, which listens on the same kind of socket while it runs.
 */
export type EngineHost = 'vscode' | 'jetbrains' | 'desktop';

interface EngineOf {
  home: string;
  /** The workspace folder's real path (`fs.realpath`): a link and its target share one engine. */
  workspace: string;
  host: EngineHost;
  /** The build's version: an update gets an engine of its own, and the old one of its host drains. */
  version: string;
}

interface PathsArgs extends EngineOf {
  platform?: NodeJS.Platform;
  tmp?: string;
}

/**
 * The socket: in the engine's folder; where that path is too long for a socket, under a short name in a folder of
 * yours in the temp folder (macOS's is long already), else in /tmp.
 */
export function socketPath({ dir, name, tmp }: { dir: string; name: string; tmp: string }): string {
  const inDir = path.join(dir, 'sock');
  if (Buffer.byteLength(inDir) <= SOCKET_PATH_MAX) return inDir;
  const uid = process.getuid ? process.getuid() : 'user';
  const short = `${crypto.createHash('sha256').update(name).digest('hex').slice(0, 16)}.sock`;
  const inTmp = path.join(tmp, `claudestrator-${uid}`, short);
  return Buffer.byteLength(inTmp) <= SOCKET_PATH_MAX ? inTmp : path.posix.join('/tmp', `claudestrator-${uid}`, short);
}

export function daemonPaths({ home, workspace, host, version, platform = process.platform, tmp = os.tmpdir() }: PathsArgs): DaemonPaths {
  const name = `${workspaceKey(workspace)}-${host}-${safe(version)}`;
  const dir = path.join(enginesDir(home), name);
  const socket = platform === 'win32' ? `\\\\.\\pipe\\claudestrator-${name}` : socketPath({ dir, name, tmp });
  return { dir, socket, info: path.join(dir, 'engine.json'), token: path.join(dir, 'engine.token'), log: path.join(dir, 'engine.log'), lock: path.join(dir, 'engine.lock'), settings: path.join(dir, 'engine-settings.json') };
}

/** The engine folders of this workspace of the host's other builds: the engines that drain when this build's starts. */
export async function otherEngines({ home, workspace, host, version }: EngineOf): Promise<string[]> {
  const prefix = `${workspaceKey(workspace)}-${host}-`;
  const mine = `${prefix}${safe(version)}`;
  const names = await fs.promises.readdir(enginesDir(home)).catch(() => [] as string[]);
  return names.filter((n) => n.startsWith(prefix) && n !== mine).map((n) => path.join(enginesDir(home), n));
}

/**
 * A folder that is yours alone (0700, also when it was there with other rights). The temp folder is shared: a folder of
 * the same name made there first by someone else, or a link to theirs, is refused rather than used for a socket.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const at = await fs.promises.lstat(dir);
  if (at.isSymbolicLink() || !at.isDirectory()) throw new Error(`${dir} is not a plain folder`);
  if (process.getuid && at.uid !== process.getuid()) throw new Error(`${dir} is not yours`);
  await fs.promises.chmod(dir, 0o700);
}

/** Makes the folders (yours alone), for the engine about to start. */
export async function prepareDirs(paths: DaemonPaths): Promise<void> {
  for (const dir of new Set([paths.dir, path.dirname(paths.socket)])) {
    if (dir.startsWith('\\\\.\\pipe')) continue;
    await ensurePrivateDir(dir);
  }
}

/** A new token for the engine about to start: 32 random bytes, readable by you only. */
export async function newToken(paths: DaemonPaths): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  await fs.promises.rm(paths.token, { force: true });
  await fs.promises.writeFile(paths.token, token, { mode: 0o600, flag: 'wx' });
  return token;
}

export const readToken = (paths: Pick<DaemonPaths, 'token'>): Promise<string | null> =>
  fs.promises.readFile(paths.token, 'utf8').then(
    (t) => t.trim() || null,
    () => null
  );

/** Whether two tokens are the same, in a time that does not tell how much of them is. */
export function sameToken(a: string, b: string): boolean {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

export async function writeInfo(paths: DaemonPaths, info: DaemonInfo): Promise<void> {
  await writeAtomic(paths.info, JSON.stringify(info));
  await fs.promises.chmod(paths.info, 0o600);
}

/** Whether a process lives (one of another user's counts: it is there). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * What a connection to the socket meets within `timeoutMs`: one that listens, no one (the system says so at once), or
 * no answer yet, which says nothing of whether one is there.
 */
function reach(socket: string, timeoutMs = 1000): Promise<'up' | 'none' | 'slow'> {
  return new Promise((resolve) => {
    const c = net.connect(socket);
    const done = (met: 'up' | 'none' | 'slow'): void => {
      clearTimeout(timer);
      c.destroy();
      resolve(met);
    };
    const timer = setTimeout(() => done('slow'), timeoutMs);
    c.once('connect', () => done('up'));
    // EAGAIN: it listens, with more waiting to be let in than it has room for.
    c.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'EAGAIN' ? 'slow' : 'none'));
  });
}

function parseInfo(text: string): DaemonInfo | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.pid !== 'number' || !Number.isInteger(o.pid) || o.pid <= 0) return null;
  if (typeof o.socket !== 'string' || typeof o.protocol !== 'number' || typeof o.version !== 'string' || typeof o.startedAt !== 'string') return null;
  return { pid: o.pid, socket: o.socket, protocol: o.protocol, version: o.version, startedAt: o.startedAt };
}

/** The engine that is up in this folder, or null: none, a broken record, its process gone, or its socket deaf. */
export async function readInfo(paths: Pick<DaemonPaths, 'info'>): Promise<DaemonInfo | null> {
  const text = await fs.promises.readFile(paths.info, 'utf8').catch(() => null);
  const info = text === null ? null : parseInfo(text);
  if (!info || !alive(info.pid)) return null;
  return (await reach(info.socket)) === 'up' ? info : null;
}

/**
 * How long a lock counts as held by a live process that is not up yet: an engine starting has no record for a moment.
 * The bot's hub renews its lock well within it.
 */
const LOCK_STARTING_MS = 60_000;

/** A lock with what tells that its holder is who took it: an engine's record, or the socket of the Telegram bot's hub. */
type HeldBy = Pick<DaemonPaths, 'lock' | 'info'> | { lock: string; hub: string };

/** The pid a lock names, or null: none, or not a pid. */
export async function lockHolder(paths: Pick<DaemonPaths, 'lock'>): Promise<number | null> {
  const holder = Number(await fs.promises.readFile(paths.lock, 'utf8').catch(() => ''));
  return Number.isInteger(holder) && holder > 0 ? holder : null;
}

/**
 * Takes the lock for this process: false while the engine, or the bot's hub, that took it lives. One whose process is
 * gone is taken over, and so is one whose pid the system gave to another program since.
 */
export async function takeLock(paths: HeldBy, pid = process.pid): Promise<boolean> {
  for (let tries = 0; tries < 2; tries++) {
    if (await tryTake(paths.lock, String(pid), { mode: 0o600 })) return true;
    const held = await readHolder(paths.lock);
    if (held === null) continue;
    const holder = Number(held.text);
    const valid = Number.isInteger(holder) && holder > 0;
    // Empty and new: another process's take that an older build is still writing.
    if (!valid && held.text === '' && held.ageMs < EMPTY_LOCK_MS) return false;
    if (valid && holder !== pid && alive(holder) && ('hub' in paths ? held.ageMs < LOCK_STARTING_MS || (await hubListens(paths.hub)) : await engineHolds({ ...paths, holder }))) return false;
    // Only the lock judged here: another process that took it over meanwhile keeps its own.
    await removeIfHeld(paths.lock, held.text);
  }
  return false;
}

/** How long an empty lock counts as one being written. */
const EMPTY_LOCK_MS = 5000;

/** Whether a hub listens there. One slow to answer does: two processes that poll one bot at once end each other. */
const hubListens = async (socket: string): Promise<boolean> => (await reach(socket)) !== 'none';

/** Whether the live process `holder` is the engine of the lock: starting, or up as its record says. */
async function engineHolds({ lock, info, holder }: { lock: string; info: string; holder: number }): Promise<boolean> {
  const taken = await fs.promises.stat(lock).then((st) => st.mtimeMs, () => 0);
  if (Date.now() - taken < LOCK_STARTING_MS) return true;
  const up = await readInfo({ info });
  return up !== null && up.pid === holder;
}

/**
 * What an engine that exits leaves: nothing that says it is up. The log stays. Nothing goes while another process
 * holds the lock: the folder is that engine's now, and so are its record, token and socket.
 */
export async function removeInfo(paths: DaemonPaths): Promise<void> {
  const holder = await lockHolder(paths);
  if (holder !== null && holder !== process.pid) return;
  await fs.promises.rm(paths.info, { force: true });
  await fs.promises.rm(paths.token, { force: true });
  if (process.platform !== 'win32') await fs.promises.rm(paths.socket, { force: true });
  await removeIfHeld(paths.lock, String(process.pid));
}
