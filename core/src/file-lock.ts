// Lock and lease files: one process holds one at a time, by creating it (O_EXCL). The task's `.lock`, its `run.lease`
// and the `moving` mark of a project's `.orch` (store.ts) are all taken, judged and let go the same way here.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * What a lock or lease file holds: the pid of the process that took it, then a token of that take. The pid says which
 * process holds it (`run.lease` names the window); the token tells one take from the next, also within one process.
 */
const holderLine = (): string => `${process.pid} ${crypto.randomBytes(8).toString('hex')}\n`;
const pidOf = (text: string): number => Number(text.trim().split(/\s+/)[0]);

/** Whether a process with this pid is there (EPERM: it is, under another user). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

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

/** Where hard links cannot be made: a file system without them. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

/**
 * Creates the file holding `text`, for this process: false when another holds it already. It appears whole: written
 * under a name of its own, then linked to its name (EEXIST if taken), so no reader finds it empty and takes it for
 * abandoned. Where links cannot be made, it is created (O_EXCL) and written, as before.
 */
async function tryTake(file: string, text: string, { mode }: { mode?: number } = {}): Promise<boolean> {
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.take`;
  const opts = mode === undefined ? { flag: 'wx' } : { flag: 'wx', mode };
  await fs.promises.writeFile(tmp, text, opts);
  try {
    await fs.promises.link(tmp, file);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return false;
    if (!NO_LINKS.has(code)) throw e;
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
  try {
    await fs.promises.writeFile(file, text, opts);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

/** What a lock or lease file holds, when it was last renewed, and how long ago that is. */
interface Held {
  text: string;
  mtimeMs: number;
  ageMs: number;
}

/** What a lock or lease file holds, or null when it is gone. */
async function readHolder(file: string): Promise<Held | null> {
  try {
    const [text, st] = await Promise.all([fs.promises.readFile(file, 'utf8'), fs.promises.stat(file)]);
    return { text, mtimeMs: st.mtimeMs, ageMs: Date.now() - st.mtimeMs };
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

interface RenewArgs {
  file: string;
  /** What this process wrote when it took the file. */
  text: string;
  everyMs: number;
  /** The file no longer holds `text`: another process took it over, or it was removed. Renewing has stopped. */
  onLost?: () => void;
}

/**
 * Renews a held file's mtime every `everyMs`, so that its age says how long its holder has been silent, not how long
 * it has held it. Returns the stop. One check at a time, and none once the file is lost or the renewal stopped: a slow
 * read must not let two checks both find it gone (told twice), nor one in flight at the stop touch a file let go.
 */
function renew({ file, text, everyMs, onLost }: RenewArgs): () => void {
  let checking = false;
  let over = false;
  const timer = setInterval(() => {
    if (checking || over) return;
    checking = true;
    void (async () => {
      try {
        if ((await fs.promises.readFile(file, 'utf8').catch(() => null)) !== text) {
          if (over) return;
          over = true;
          clearInterval(timer);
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
  }, everyMs);
  timer.unref();
  return () => {
    over = true;
    clearInterval(timer);
  };
}

/**
 * Cross-process mutex on a lock file (O_EXCL create), held for a read-transition-append. Only the claudestrator CLI or
 * plugin can hold it besides this process; waiting for them is a timer, so the extension host keeps running meanwhile.
 * A lock left by a crashed process is taken over at once, one older than `staleMs` (a holder that hangs) as well.
 * While `fn` runs its lock is renewed, so a long one (a move that copies a worktree across volumes, a handoff that
 * copies every transcript) holds it to the end: a write that came meanwhile would land in what was copied already.
 * The folder must be there: a task deleted while its run still ends does not come back as a folder with one event.
 */
async function withLock<T>(file: string, fn: () => Promise<T>, { timeoutMs = 10000, staleMs = 10000 }: { timeoutMs?: number; staleMs?: number } = {}): Promise<T> {
  const started = Date.now();
  const mine = holderLine();
  for (let tries = 0; ; tries++) {
    // Checked first, and paused between tries: a lock that cannot be read (a folder, no permission) is waited out, not spun on.
    if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs}ms waiting for ${file}`);
    if (tries > 0) await new Promise((r) => setTimeout(r, 15));
    let taken: boolean;
    try {
      taken = await tryTake(file, mine);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${path.dirname(file)} is gone (the task was deleted)`);
      throw e;
    }
    if (taken) break;
    const held = await readHolder(file);
    if (held === null) continue; // released between our open and the read, or not readable
    // Its holder is gone, or silent far past its renewals: a holder that slept (a laptop's lid) renews on waking
    // within a third of `staleMs`, so only a hung one is that quiet while it lives.
    if (holderGone(held.text) || held.ageMs > (alive(pidOf(held.text)) ? 3 * staleMs : staleMs)) await removeIfHeld(file, held.text);
  }
  const stop = renew({ file, text: mine, everyMs: Math.max(1, Math.floor(staleMs / 3)) });
  try {
    return await fn();
  } finally {
    stop();
    // Ours only: one held past `staleMs` may have been taken over, and the new holder's stays.
    await removeIfHeld(file, mine);
  }
}

export type { Held };
export { alive, holderGone, holderLine, pidOf, readHolder, removeIfHeld, renew, tryTake, withLock };
