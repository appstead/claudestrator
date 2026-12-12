// The reviews a plugin runs by itself, on this machine, outside Claudestrator's tasks (prowl's and ccpr's): each lists
// itself in ~/.claudestrator/runs/<id>.json while it runs. Claudestrator shows them, follows their logs, stops one
// and runs it again. It never runs what an entry names unless you ask, and stops only a process running that script.
import { execFile, spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { CONFIG_DIR } from './config-util';
import type { PluginRunView } from './wire';

/** A run as the plugin listed it. */
interface RunEntry {
  plugin: string;
  pid: number;
  /** The node that runs it, and its script and arguments: what runs it again (with --force). */
  node: string;
  script: string;
  argv: string[];
  repoRoot: string;
  pr: number;
  url: string;
  title: string;
  scenario: string;
  /** Null: it runs in a terminal, where its output goes. */
  log: string | null;
  startedAt: string;
  endedAt?: string;
  status: 'running' | 'stopped';
}

/** What reaches past the files: the command line of a process, a signal to one, and a run started again. */
interface RunProcesses {
  /** Its command line, or null when no such process runs. */
  commandOf(pid: number): Promise<string | null>;
  kill(pid: number): void;
  start(run: { node: string; script: string; argv: string[]; cwd: string }): void;
}

interface RunsWhere {
  home?: string | undefined;
  processes: RunProcesses;
}

/** How much of a log a list reads for its round and last line, and a first look at it shows. */
const TAIL = 64 * 1024;
/** The most a later look at a log gets at once. */
const CHUNK = 512 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

const runsDir = (home: string | undefined): string => path.join(home ?? os.homedir(), CONFIG_DIR, 'runs');

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function parseEntry(raw: unknown): RunEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const { plugin, pid, node, script, argv, repoRoot, pr, url, title, scenario, log, startedAt, endedAt, status } = e;
  if (!str(plugin) || !str(node) || !str(script) || !str(repoRoot) || !str(url) || !str(scenario) || !(str(log) || log === null) || !str(startedAt)) return null;
  if (!Number.isInteger(pid) || (pid as number) <= 0 || !Number.isInteger(pr) || (pr as number) <= 0) return null;
  if (!Array.isArray(argv) || !argv.every((a): a is string => typeof a === 'string')) return null;
  if (status !== 'running' && status !== 'stopped') return null;
  if (!URL.canParse(url)) return null;
  return { plugin, pid: pid as number, node, script, argv, repoRoot, pr: pr as number, url, title: typeof title === 'string' ? title : '', scenario, log, startedAt, ...(str(endedAt) && { endedAt }), status };
}

async function readEntry({ home, id }: { home: string | undefined; id: string }): Promise<RunEntry> {
  if (!ID.test(id)) throw new Error(`No run ${id}`);
  let text: string;
  try {
    text = await fs.readFile(path.join(runsDir(home), `${id}.json`), 'utf8');
  } catch {
    throw new Error('This review is no longer listed: it ended');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = null;
  }
  const entry = parseEntry(raw);
  if (!entry) throw new Error(`${id}.json in ${runsDir(home)} is not a run Claudestrator can read`);
  return entry;
}

/**
 * Whether the run's process is still that run: a pid alone may have gone to another process since. Its command line
 * is its node running its script (the script its first argument), not one that only names the script somewhere.
 */
async function isRunning(entry: RunEntry, processes: RunProcesses): Promise<boolean> {
  if (entry.status !== 'running') return false;
  const command = await processes.commandOf(entry.pid);
  return command !== null && runsScript(command, entry);
}

function runsScript(command: string, { node, script }: Pick<RunEntry, 'node' | 'script'>): boolean {
  for (let at = command.indexOf(` ${script}`); at > 0; at = command.indexOf(` ${script}`, at + 1)) {
    const program = command.slice(0, at);
    const after = command.slice(at + 1 + script.length);
    if ((program === node || path.basename(program) === path.basename(node)) && (after === '' || after.startsWith(' '))) return true;
  }
  return false;
}

/** The last `bytes` of a file from `from` (the end's last `bytes` without it), and its size. */
async function readPart(file: string, { from, bytes }: { from: number | null; bytes: number }): Promise<{ text: string; size: number; start: number }> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, 'r');
  } catch {
    return { text: '', size: 0, start: 0 };
  }
  try {
    const { size } = await handle.stat();
    const start = from === null || from > size ? Math.max(0, size - bytes) : from;
    const length = Math.min(bytes, size - start);
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, start);
    return { text: buf.toString('utf8'), size: start + length, start };
  } finally {
    await handle.close();
  }
}

/** What a log's end said, by its file, while it is the size and age it was then: a list reads only what changed. */
const summaries = new Map<string, { size: number; mtimeMs: number; summary: { round: number | null; last: string } }>();

async function logSummary(file: string): Promise<{ round: number | null; last: string }> {
  const st = await fs.stat(file).catch(() => null);
  if (!st) return summarize('');
  const known = summaries.get(file);
  if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) return known.summary;
  const summary = summarize((await readPart(file, { from: null, bytes: TAIL })).text);
  summaries.set(file, { size: st.size, mtimeMs: st.mtimeMs, summary });
  return summary;
}

/** The round a log was last in, and its last line, as a list shows them. */
function summarize(text: string): { round: number | null; last: string } {
  const rounds = [...text.matchAll(/\bround (\d+)\b/g)];
  const lastRound = rounds[rounds.length - 1];
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return { round: lastRound ? Number(lastRound[1]) : null, last: lines[lines.length - 1] ?? '' };
}

/** Every run listed on this machine, the running ones first, then by when they started (newest first). */
async function listRuns({ home, processes }: RunsWhere): Promise<PluginRunView[]> {
  let names: string[];
  try {
    names = await fs.readdir(runsDir(home));
  } catch {
    return [];
  }
  const ids = names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length)).filter((id) => ID.test(id));
  const logs = new Set<string>();
  const views = await Promise.all(ids.map(async (id): Promise<PluginRunView | null> => {
    let entry: RunEntry;
    try {
      entry = await readEntry({ home, id });
    } catch {
      return null;
    }
    const state = entry.status === 'stopped' ? 'stopped' : (await isRunning(entry, processes)) ? 'running' : 'ended';
    if (entry.log !== null) logs.add(entry.log);
    const summary = entry.log === null ? summarize('') : await logSummary(entry.log);
    const repo = new URL(entry.url).pathname.split('/').slice(1, 3).join('/');
    return { id, plugin: entry.plugin, pr: entry.pr, url: entry.url, title: entry.title, repo, repoRoot: entry.repoRoot, scenario: entry.scenario, startedAt: entry.startedAt, ...(entry.endedAt && { endedAt: entry.endedAt }), state, log: entry.log !== null, ...summary };
  }));
  // A log no run lists any more is forgotten.
  for (const file of summaries.keys()) if (!logs.has(file)) summaries.delete(file);
  const rank = { running: 0, stopped: 1, ended: 2 } as const;
  return views.filter((v): v is PluginRunView => v !== null).sort((a, b) => rank[a.state] - rank[b.state] || b.startedAt.localeCompare(a.startedAt));
}

/**
 * A run's log from `from` (a byte offset a previous look returned), or its end's last part without it. `reset`: the
 * log is shorter than `from`, so it was started over (a run again), and `text` is the end of the new one. A run with no
 * log has nothing to read, until it runs again with one.
 */
async function runLog({ home, id, from }: { home?: string | undefined; id: string; from: number | null }): Promise<{ text: string; next: number; reset: boolean }> {
  const entry = await readEntry({ home, id });
  if (entry.log === null) return { text: '', next: 0, reset: false };
  const part = await readPart(entry.log, { from, bytes: from === null ? TAIL : CHUNK });
  return { text: part.text, next: part.size, reset: from !== null && part.start !== from };
}

/** Stops a running review as Ctrl-C would: it cleans up after itself and stays listed as stopped. */
async function stopRun({ home, id, processes }: RunsWhere & { id: string }): Promise<void> {
  const entry = await readEntry({ home, id });
  if (!(await isRunning(entry, processes))) throw new Error('This review is not running');
  processes.kill(entry.pid);
}

/**
 * Runs a review that stopped or ended again, as `<script> <PR> --scenario <name> --force` from its repository, once
 * `confirm` (the editor's own dialog) says yes: the entry is a file, and what it names runs on this machine.
 */
async function runAgain({ home, id, processes, confirm }: RunsWhere & { id: string; confirm: (q: { message: string; detail: string }) => Promise<void> }): Promise<void> {
  const entry = await readEntry({ home, id });
  if (await isRunning(entry, processes)) throw new Error('This review is still running');
  for (const file of [entry.node, entry.script, entry.repoRoot]) {
    try {
      await fs.access(file);
    } catch {
      throw new Error(`${file} is gone: run the review again from its repository`);
    }
  }
  const argv = [...entry.argv.filter((a) => a !== '--force'), '--force'];
  await confirm({ message: `Run ${entry.plugin}'s review of #${entry.pr} again?`, detail: `${[entry.node, entry.script, ...argv].join(' ')}\n\nin ${entry.repoRoot}` });
  processes.start({ node: entry.node, script: entry.script, argv, cwd: entry.repoRoot });
}

/** Takes a review that is no longer running off the list. */
async function dismissRun({ home, id, processes }: RunsWhere & { id: string }): Promise<void> {
  const entry = await readEntry({ home, id });
  if (await isRunning(entry, processes)) throw new Error('This review is still running: stop it first');
  await fs.rm(path.join(runsDir(home), `${id}.json`), { force: true });
}

/** This machine's processes: `ps` for a command line (POSIX; on Windows none is found, so nothing is stopped). */
const machineProcesses: RunProcesses = {
  commandOf: (pid) => new Promise((resolve) => {
    if (process.platform === 'win32') return resolve(null);
    execFile('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 5000 }, (err, stdout) => resolve(err ? null : String(stdout).trim() || null));
  }),
  kill: (pid) => process.kill(pid, 'SIGTERM'),
  start: ({ node, script, argv, cwd }) => {
    // It detaches itself, as from its hook, and writes its own log.
    spawn(node, [script, ...argv], { cwd, detached: true, stdio: 'ignore' }).unref();
  },
};

export type { RunProcesses };
export { listRuns, runLog, stopRun, runAgain, dismissRun, machineProcesses };
