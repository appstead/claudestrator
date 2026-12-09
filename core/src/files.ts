// File checks and writes without blocking the extension host.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';

/** Whether a path exists. */
const exists = (p: string): Promise<boolean> =>
  fs.promises.access(p).then(
    () => true,
    () => false
  );

/**
 * Writes a file whole or not at all: into a temporary file next to it, then renamed over it. A crash or a full disk
 * mid-write leaves the old file, never half a config.yaml that stops every task. A link (a config kept in your
 * dotfiles) stays a link: the file it points to is the one replaced.
 */
async function writeAtomic(file: string, text: string, { mode: wanted }: { mode?: number } = {}): Promise<void> {
  const target = await fs.promises.realpath(file).catch(() => file);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  // The mode asked for, else the file's own: the new file has it from the start, never readable by others meanwhile.
  const mode = wanted ?? (await fs.promises.stat(target).then(
    (st) => st.mode & 0o777,
    () => undefined
  ));
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmp, text, mode === undefined ? {} : { mode });
    await fs.promises.rename(tmp, target);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}

/**
 * Writes a file in a folder others may write too (an agent's sandbox reaches the workspace): into a new temporary
 * file, then renamed onto the name. A link planted under that name is replaced, never followed, so the text cannot
 * land in the file it points to (`~/.zshrc`). With `mode` (a secret's 0600) the file has it from the start.
 */
async function writeReplacing(file: string, text: string, { mode }: { mode?: number } = {}): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmp, text, mode === undefined ? { flag: 'wx' } : { flag: 'wx', mode });
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}

/** A path with its links followed as far as it exists: the nearest existing ancestor's real path, then what is left as written. */
async function realpathLoose(p: string): Promise<string> {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; ) {
    try {
      return path.join(await fs.promises.realpath(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Writes `rel` below `base` (the folder a project, a library or a skills folder keeps its files in: it may be a link
 * itself, to dotfiles say) so that nothing below it leads the text elsewhere. A folder in `rel` that is a link (a
 * checked-in `.claude/skills/x -> ~/.ssh`, a `prompts/sub` planted in a clone) would let a write land where the path
 * does not say, so the folder is resolved first and refused when it is not where `rel` names it; the file itself is
 * replaced, never written through (`writeReplacing`).
 */
async function writeBelow({ base, rel, text }: { base: string; rel: string; text: string }): Promise<void> {
  const dir = path.dirname(path.join(base, rel));
  const expected = path.join(await realpathLoose(base), path.dirname(rel));
  const same = (a: string, b: string): boolean => (process.platform === 'darwin' || process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!same(await realpathLoose(dir), expected)) throw new Error(`${path.join(base, rel)} is not written: a folder on its way is a link that leads somewhere else`);
  await fs.promises.mkdir(expected, { recursive: true });
  // Made just now, under the real path: a link put there since would show here.
  if (!same(await fs.promises.realpath(expected), expected)) throw new Error(`${path.join(base, rel)} is not written: a folder on its way changed while it was made`);
  await writeReplacing(path.join(expected, path.basename(rel)), text);
}

/** A file's size and change time, '' when it is not there: whether it changed since it was read. */
const signature = (file: string): Promise<string> =>
  fs.promises.stat(file).then(
    (st) => `${st.size}:${st.mtimeMs}`,
    () => ''
  );

/**
 * The folder Claudestrator's own temporary files live in: the sandbox's settings, commit messages, PR bodies, a copy of
 * a repo's index. It sits in the system temp folder (the user's own runtime folder, `XDG_RUNTIME_DIR`, when there is
 * one), which checks and git hooks may write on macOS (`mktemp` writes there whatever TMPDIR says), so every sandbox
 * keeps them out of this one: a check could otherwise change the sandbox of the command after it, or the message of
 * the next commit. One per user: /tmp is shared on Linux, and its name is predictable (see `ownTemp`).
 */
const ownTempRoot = (): string => path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `claudestrator-${process.getuid ? process.getuid() : 'user'}`);

/**
 * Creates the folder of `ownTempRoot` and makes sure it is ours: its name is predictable and /tmp is shared, so
 * another user could have made it first, or put a link there to a folder of theirs. A real folder, owned by this user,
 * that nobody else can enter; a mode too open on our own folder is closed, anything else throws.
 */
async function ensureOwnTempRoot(): Promise<string> {
  const root = ownTempRoot();
  await fs.promises.mkdir(path.dirname(root), { recursive: true });
  await fs.promises.mkdir(root, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'EEXIST') throw e;
  });
  const st = await fs.promises.lstat(root);
  if (!st.isDirectory()) throw new Error(`${root} is not a folder of ours (it is ${st.isSymbolicLink() ? 'a link' : 'not a folder'}): remove it`);
  if (process.getuid && st.uid !== process.getuid()) throw new Error(`${root} belongs to another user: remove it`);
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) await fs.promises.chmod(root, 0o700);
  return root;
}

/** A new folder of Claudestrator's own for temporary files, `prefix` and a random suffix. */
async function ownTemp(prefix: string): Promise<string> {
  return fs.promises.mkdtemp(path.join(await ensureOwnTempRoot(), prefix));
}

export { exists, ownTemp, ownTempRoot, realpathLoose, signature, writeAtomic, writeBelow, writeReplacing };
