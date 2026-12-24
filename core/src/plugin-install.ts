// Plugins installed from git: the catalog of the ones there are (core/plugins/catalog.json, read online from this
// repository's main so a new plugin shows without a release, the copy built in when offline), a clone of one in
// ~/.claudestrator/plugins/<name> with the setup its catalog entry names, and later its update or removal.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import builtInCatalog from '../plugins/catalog.json';
import { CONFIG_DIR } from './config-util';
import { exists } from './files';
import { exec, getChildEnv, HOST_GIT, nonInteractiveGit, SLOW_GIT_MS } from './git';
import { isRecord } from './narrow';

/** Where the catalog is read from: the file this build carries, as main has it now. */
const CATALOG_URL = 'https://raw.githubusercontent.com/appstead/claudestrator/main/core/plugins/catalog.json';
const CATALOG_MS = 5000;
/** How long one setup step may take: an `npm ci` and a build on a slow network. */
const SETUP_MS = 15 * 60_000;

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A repository as git clones it over the network: https, ssh, or scp-like `git@host:path`. */
const REPO = /^(https:\/\/|ssh:\/\/|git@[\w.-]+:)[\w@%+=:,./~-]+$/;
/** A word of a setup step: run without a shell, on Windows through cmd.exe, so nothing in it may be shell syntax. */
const WORD = /^[\w@%+=:,./-]+$/;

/** What makes a repository a plugin here: where it is, what turns a clone of it into one, and its library file. */
interface GitSource {
  name: string;
  repo: string;
  /** Each a command and its arguments, run in the clone in order. */
  setup: readonly (readonly string[])[];
  /** Its library's .yaml, relative to the clone. */
  library: string;
}

/** A plugin of the catalog. */
interface CatalogEntry extends GitSource {
  description: string;
  /** Its picture, relative to the repository: shown on its card and in its popup. */
  icon?: string;
  /** What it is called here (Git, for githor). */
  title?: string;
  /** What the machine must have for it. */
  needs?: string[];
  /** What it adds, each with an icon of the page's. */
  gets?: { icon: string; text: string }[];
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** How a command runs: `exec` here, a fake in tests. Never rejects. */
type Run = (cmd: string, args: readonly string[], opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>;

const machineRun: Run = (cmd, args, opts) => exec(cmd, args, opts);

/** A library path inside the clone: relative, and no way out of it. */
const insideClone = (p: string): boolean => p.length > 0 && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..') && /\.ya?ml$/i.test(p);

/** A picture of the repository's: relative, no way out of it, and a kind of picture a page shows. */
const repoPicture = (p: string): boolean => p.length > 0 && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..') && /\.(png|jpe?g|gif|webp|svg)$/i.test(p);

/** The catalog's entries, narrowed: one that is not as it should be is left out, not the catalog. */
function parseCatalog(raw: unknown): CatalogEntry[] {
  if (!isRecord(raw) || !Array.isArray(raw.plugins)) throw new Error('the plugin catalog has no list of plugins');
  return raw.plugins.flatMap((p): CatalogEntry[] => {
    if (!isRecord(p)) return [];
    const { name, description, repo, setup, library, icon, title, needs, gets } = p;
    if (typeof name !== 'string' || !NAME.test(name) || typeof repo !== 'string' || !REPO.test(repo)) return [];
    if (!Array.isArray(setup) || !setup.every((s): s is string[] => Array.isArray(s) && s.length > 0 && s.every((w) => typeof w === 'string' && WORD.test(w)))) return [];
    const file = library === undefined ? 'library.yaml' : library;
    if (typeof file !== 'string' || !insideClone(file)) return [];
    const entry: CatalogEntry = { name, description: typeof description === 'string' ? description : '', repo, setup, library: file };
    if (typeof icon === 'string' && repoPicture(icon)) entry.icon = icon;
    if (typeof title === 'string' && title) entry.title = title;
    if (Array.isArray(needs)) entry.needs = needs.filter((n): n is string => typeof n === 'string');
    if (Array.isArray(gets)) entry.gets = gets.flatMap((g) => (isRecord(g) && typeof g.icon === 'string' && /^[a-z]+$/.test(g.icon) && typeof g.text === 'string' ? [{ icon: g.icon, text: g.text }] : []));
    return [entry];
  });
}

/** The catalog as main has it, or the copy this build carries when it cannot be read (offline, a broken file). */
async function readCatalog({ fetch = globalThis.fetch }: { fetch?: typeof globalThis.fetch } = {}): Promise<{ entries: CatalogEntry[]; online: boolean }> {
  try {
    const res = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(CATALOG_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // What this version says of a plugin stays where the catalog online says nothing of it.
    const mine = new Map(parseCatalog(builtInCatalog).map(({ title, needs, gets, name }) => [name, { ...(title && { title }), ...(needs && { needs }), ...(gets && { gets }) }]));
    return { entries: parseCatalog(await res.json()).map((e) => ({ ...mine.get(e.name), ...e })), online: true };
  } catch {
    return { entries: parseCatalog(builtInCatalog), online: false };
  }
}

/** A repository named by you: cloned as it is, with no setup, its library.yaml at its root. */
function sourceFromUrl(url: string): GitSource {
  const repo = url.trim();
  if (!REPO.test(repo)) throw new Error('A git repository is an https:// or ssh:// address, or git@host:owner/name');
  const name = (repo.replace(/\/+$/, '').split(/[/:]/).pop() ?? '').replace(/\.git$/i, '').toLowerCase();
  if (!NAME.test(name)) throw new Error(`${repo} names no folder a plugin can be kept in`);
  return { name, repo, setup: [], library: 'library.yaml' };
}

/** Where plugins installed from git are kept. */
const pluginsDir = (home: string = os.homedir()): string => path.join(home, CONFIG_DIR, 'plugins');

/** git as Claudestrator runs it for itself: no hook, no prompt for a password it cannot answer. */
function git({ run, cwd, args }: { run: Run; cwd: string; args: readonly string[] }): Promise<ExecResult> {
  const env = getChildEnv();
  return run('git', [...HOST_GIT, ...args], { cwd, timeoutMs: SLOW_GIT_MS, env: { ...env, ...nonInteractiveGit({ env, sshCommand: undefined }) } });
}

const tail = (r: ExecResult): string => (r.stderr.trim() || r.stdout.trim()).split('\n').slice(-5).join('\n');

/** Runs a source's setup in its clone, step by step; the first that fails stops it, with its output. */
async function runSetup({ run, dir, setup }: { run: Run; dir: string; setup: GitSource['setup'] }): Promise<void> {
  for (const [cmd, ...args] of setup) {
    if (!cmd) continue;
    // Windows runs npm and the like as .cmd files, which start only through cmd.exe; the words are plain (WORD).
    const r = process.platform === 'win32' ? await run('cmd.exe', ['/d', '/s', '/c', [cmd, ...args].join(' ')], { cwd: dir, timeoutMs: SETUP_MS }) : await run(cmd, args, { cwd: dir, timeoutMs: SETUP_MS });
    if (r.code !== 0) throw new Error(`${[cmd, ...args].join(' ')} failed${r.code === 127 ? ` (${cmd} is not installed)` : ''}: ${tail(r)}`);
  }
}

/**
 * Clones a plugin into ~/.claudestrator/plugins/<name> and runs its setup there. Resolves to its library file. Whatever
 * fails leaves no folder behind.
 */
async function installFromGit({ source, run = machineRun, home }: { source: GitSource; run?: Run; home?: string }): Promise<string> {
  const root = pluginsDir(home);
  const dir = path.join(root, source.name);
  if (await exists(dir)) throw new Error(`${source.name} is installed already, in ${dir}`);
  await fs.promises.mkdir(root, { recursive: true });
  try {
    const clone = await git({ run, cwd: root, args: ['clone', '--quiet', '--', source.repo, dir] });
    if (clone.code !== 0) throw new Error(`git could not clone ${source.repo}: ${tail(clone)}`);
    await runSetup({ run, dir, setup: source.setup });
    const file = path.join(dir, source.library);
    if (!(await exists(file))) throw new Error(`${source.repo} has no ${source.library}: it is not a Claudestrator plugin, or it needs a setup this does not know. Clone it and add its folder instead.`);
    return file;
  } catch (e) {
    await fs.promises.rm(dir, { recursive: true, force: true });
    throw e;
  }
}

/** A library installed from git: its clone and where it came from. */
interface GitInstall {
  dir: string;
  name: string;
  repo: string;
}

/** The clone a library file is in, when it is one of ~/.claudestrator/plugins; null for any other library. */
async function gitInstallOf({ file, run = machineRun, home }: { file: string; run?: Run; home?: string }): Promise<GitInstall | null> {
  const rel = path.relative(pluginsDir(home), file);
  const name = rel.split(path.sep)[0] ?? '';
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !NAME.test(name)) return null;
  const dir = path.join(pluginsDir(home), name);
  if (!(await exists(path.join(dir, '.git')))) return null;
  // As it was cloned from: `remote get-url` would rewrite it by your `url.*.insteadOf` (https to ssh, say).
  const origin = await git({ run, cwd: dir, args: ['config', '--get', 'remote.origin.url'] });
  return origin.code === 0 ? { dir, name, repo: origin.stdout.trim() } : null;
}

/**
 * Whether two addresses name one repository: `.git`, a trailing slash and case aside (GitHub's names ignore case), and
 * over https or ssh alike (`git@github.com:o/r`, `ssh://git@github.com/o/r`, `https://github.com/o/r`).
 */
const sameRepo = (a: string, b: string): boolean => {
  const norm = (r: string): string =>
    r
      .trim()
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .replace(/^(?:https:\/\/|ssh:\/\/)?(?:[\w.-]+@)?([\w.-]+)[:/]/i, '$1/')
      .toLowerCase();
  return norm(a) === norm(b);
};

/** The repository a folder of yours was cloned from, wherever it is; null for one that is not a clone. */
async function originOf({ dir, run = machineRun }: { dir: string; run?: Run }): Promise<string | null> {
  if (!(await exists(dir))) return null;
  const origin = await git({ run, cwd: dir, args: ['config', '--get', 'remote.origin.url'] });
  return origin.code === 0 && origin.stdout.trim() ? origin.stdout.trim() : null;
}

/** How many commits its branch upstream has that the clone has not: null when that cannot be told (offline, no upstream). */
async function behindBy({ dir, run = machineRun }: { dir: string; run?: Run }): Promise<number | null> {
  const fetched = await git({ run, cwd: dir, args: ['fetch', '--quiet'] });
  if (fetched.code !== 0) return null;
  const count = await git({ run, cwd: dir, args: ['rev-list', '--count', 'HEAD..@{u}'] });
  const n = Number(count.stdout.trim());
  return count.code === 0 && Number.isInteger(n) ? n : null;
}

/** Brings a clone up to its upstream (never merging: one with commits of its own stays as it is), then runs its setup again. */
async function updateFromGit({ dir, setup, run = machineRun }: { dir: string; setup: GitSource['setup']; run?: Run }): Promise<void> {
  const pulled = await git({ run, cwd: dir, args: ['pull', '--ff-only', '--quiet'] });
  if (pulled.code !== 0) throw new Error(`git could not update ${dir}: ${tail(pulled)}`);
  await runSetup({ run, dir, setup });
}

/** Deletes a clone of ~/.claudestrator/plugins, and nothing outside it. */
async function removeInstall({ dir, home }: { dir: string; home?: string }): Promise<void> {
  if (path.dirname(dir) !== pluginsDir(home) || !NAME.test(path.basename(dir))) throw new Error(`${dir} is not a plugin installed from git`);
  await fs.promises.rm(dir, { recursive: true, force: true });
}

export type { CatalogEntry, GitSource, GitInstall, Run };
export { CATALOG_URL, git, machineRun, parseCatalog, readCatalog, sourceFromUrl, pluginsDir, installFromGit, gitInstallOf, originOf, sameRepo, behindBy, updateFromGit, removeInstall };
