// Where a config's files are, how they are read, and the small helpers every part of the config shares.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CONFIG_DIR = '.claudestrator';
const CONFIG_FILE = 'config.yaml';
const PROMPTS_DIR = 'prompts';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const projectConfigFile = (workspace: string): string => path.join(workspace, CONFIG_DIR, CONFIG_FILE);
const userConfigFile = (home: string = os.homedir()): string => path.join(home, CONFIG_DIR, CONFIG_FILE);

/** The largest config, instruction or context file read: anything bigger is a mistake, not a prompt. */
const MAX_FILE = 1024 * 1024;

/**
 * Reads a config, instruction or context file: a regular file of at most MAX_FILE. A path a config names may point
 * anywhere, and `/dev/zero` or a FIFO would otherwise hang the extension host for every extension in the window.
 */
async function readBounded(file: string): Promise<string> {
  const st = await fs.promises.stat(file);
  if (!st.isFile()) throw new Error(`${file} is not a regular file`);
  if (st.size > MAX_FILE) throw new Error(`${file} is larger than ${MAX_FILE / 1024} KB`);
  return fs.promises.readFile(file, 'utf8');
}

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';

const defined = <T extends object>(obj: T): Partial<T> => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

const within = (abs: string, root: string): boolean => abs === root || abs.startsWith(root + path.sep);

/** A file's text, or null when it is not there. */
async function readIfThere(file: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

export { CONFIG_DIR, CONFIG_FILE, PROMPTS_DIR, clone, projectConfigFile, userConfigFile, readBounded, missing, defined, within, readIfThere };
