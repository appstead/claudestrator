// Gates: a repo's lint/typecheck/test commands, run against its changes after a code or tests stage.
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { getChildEnv, GitRepo } from './git';
import { writeReplacing } from './files';
import { plainLauncher, type Launcher } from './sandbox';
import { AGENT_ENV, credentialVars, GITHUB_TOKENS } from './settings';
import { isRecord } from './narrow';
import type { Gate, RepoConfig } from './types';
import type { GateCheck, GateResult, GateTry, LastCheck, RepoGates } from './wire';

/** What an agent reads of a failing check: its last lines, a long line cut, all of it within a few KB. The log has it all. */
const TAIL_LINES = 40;
const TAIL_LINE_CHARS = 400;
const TAIL_CHARS = 6000;
/** Output kept per gate: the end of it, which is where a failure shows. */
const KEEP_CHARS = 4 * 1024 * 1024;
/** How long a gate gets after SIGTERM before its process group is killed. */
const KILL_GRACE_MS = 3000;
/** How long output may still arrive after the shell has exited, from what it left running. */
const DRAIN_MS = 500;
// Gate commands print plain text: colour codes are noise in the tail an agent reads, and some tools only colour on a terminal anyway.
// CI: test runners that watch by default (react-scripts test, ng test, vitest) run once and exit, as on a CI server.
const PLAIN_ENV = { NO_COLOR: '1', FORCE_COLOR: '0', CI: 'true' };
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const slug = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '_');

/** The end of a check's output, cut to size: one line of a JSON report or minified code can be a megabyte. */
function tailOf(output: string): string {
  const lines = output
    .trimEnd()
    .split('\n')
    .slice(-TAIL_LINES)
    .map((l) => (l.length > TAIL_LINE_CHARS ? `${l.slice(0, TAIL_LINE_CHARS)}… (${l.length - TAIL_LINE_CHARS} more characters)` : l));
  const tail = lines.join('\n');
  return tail.length > TAIL_CHARS ? `…\n${tail.slice(tail.indexOf('\n', tail.length - TAIL_CHARS) + 1)}` : tail;
}

/** Why a check cannot run from `cwd` (missing, not a folder, or outside the repo), or null when it can. */
async function cwdProblem(repoDir: string, cwd: string): Promise<string | null> {
  try {
    const [root, real] = await Promise.all([fs.promises.realpath(repoDir), fs.promises.realpath(cwd)]);
    if (!(await fs.promises.stat(real)).isDirectory()) return `its dir ${path.relative(repoDir, cwd)} is not a folder`;
    if (real !== root && !real.startsWith(root + path.sep)) return `its dir ${path.relative(repoDir, cwd)} leads out of the repo`;
    return null;
  } catch {
    return `its dir ${path.relative(repoDir, cwd) || '.'} does not exist`;
  }
}

/** Output as an agent should read it: no colour codes, and a progress line redrawn with \r keeps only its last state. */
function plain(output: string): string {
  return output
    .replace(ANSI, '')
    .split('\n')
    .map((line) => line.slice(line.lastIndexOf('\r') + 1).trimEnd())
    .join('\n');
}

/**
 * The environment a gate or a git hook runs in: yours without its credentials. What runs there is code the agents
 * wrote or changed (a test, a package.json script), which must not find a token to send somewhere, nor drive
 * Claudestrator (AGENT_ENV).
 */
function withoutCredentials(env: NodeJS.ProcessEnv, keep: string[] = []): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of [...credentialVars(env), ...GITHUB_TOKENS]) if (!keep.includes(name)) delete out[name];
  out[AGENT_ENV] = '1';
  return out;
}

/** What a sandboxed command that failed on a write or a read it may not do says (Go, Rust and Python in lower case). */
const SANDBOX_REFUSAL = /operation not permitted|\bEPERM\b|read-only file system|\bEROFS\b|CONNECT tunnel failed, response 403/i;
const SANDBOX_HINT = 'note: checks and git hooks run in the sandbox (policy.sandbox): they write only in the repo and in temp files, and reach only the package registries. What it refused is no fault of the code: a tool that writes elsewhere (a build cache) needs that folder in policy.writable, a host it needs goes in policy.network.';
/**
 * What a test says when the sandbox refuses it a local port (macOS): Node's `listen EPERM`, Go's `bind: operation not
 * permitted`. No change of the agent's fixes that, so it goes to you at once.
 */
const LOCAL_PORT_REFUSAL = /\b(?:listen|bind)\b[^\n]{0,80}?(?:EPERM|operation not permitted)/i;
const LOCAL_PORT_HINT = 'note: checks and git hooks run in the sandbox (policy.sandbox), which on macOS opens no local port: a test that starts a server on 127.0.0.1 needs "Local ports" in Settings → Safety (policy.localPorts).';

/**
 * What a command that wanted Docker says in the sandbox, which gives it none: its config read refused (EPERM on
 * ~/.docker/config.json), the daemon's socket out of reach, Testcontainers finding no container runtime.
 */
const DOCKER_REFUSAL = /\.docker[\\/]config\.json|docker\.sock\b|\bdocker daemon\b|\bcontainer runtime\b/i;
const DOCKER_HINT = 'note: checks and git hooks run in the sandbox (policy.sandbox), which gives them no Docker, and no setting does: Docker would let them out of it. No change of the code fixes that. A test that starts its database or Redis in a container needs, from you, either its services named on the repo in config.yaml (repos.<name>.services: Claudestrator starts them outside the sandbox before the checks, once you let them) or: 1) those services started outside the sandbox, on 127.0.0.1, with a test database of its own (the tests may wipe it); 2) "Let commands open local ports" in Settings → Safety (policy.localPorts), so the test reaches them; 3) their URLs exported in your login shell (~/.zprofile), then VS Code quit and opened again, since it reads that environment only when it starts (a .env file is out of the sandbox\'s reach); 4) those variables named in "Variables checks and git hooks still get" in Settings → Safety (policy.checkEnv) when a URL carries a password.';

/** What the sandbox refused a command, by what it said: Docker, a local port, or something else (a folder, a host). */
type SandboxRefusal = 'docker' | 'localPort' | 'other';

function sandboxRefusal(output: string): SandboxRefusal | null {
  // Docker's own words carry no EPERM when it finds no socket.
  if (DOCKER_REFUSAL.test(output)) return 'docker';
  if (!SANDBOX_REFUSAL.test(output)) return null;
  return LOCAL_PORT_REFUSAL.test(output) ? 'localPort' : 'other';
}

const SANDBOX_HINTS: Record<SandboxRefusal, string> = { docker: DOCKER_HINT, localPort: LOCAL_PORT_HINT, other: SANDBOX_HINT };

/**
 * The note under a sandboxed command's output (a check's, a git hook's) when the sandbox refused it something: which
 * setting allows it, since no change to the code does. Empty when it refused nothing.
 */
function sandboxNote(output: string): string {
  const refused = sandboxRefusal(output);
  return refused ? `\n${SANDBOX_HINTS[refused]}` : '';
}

interface ShellRun {
  code: number;
  output: string;
  /** Why it was killed: it ran out of time, or the task was stopped. */
  killed?: 'timeout' | 'stopped';
}

/**
 * Runs a gate command in a process group of its own, so a timeout or a stopped task ends everything it started
 * (test workers, a dev server), not only the shell. stdout and stderr are kept in one text, in the order they arrive.
 */
interface ShellOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** How the command starts: in the sandbox, or plainly (the default). */
  launch?: Launcher | undefined;
  /** What it reads on stdin (a pre-push hook reads the refs it pushes). */
  input?: string | undefined;
}

async function runShell(cmd: string, { cwd, env, timeoutMs, signal, launch = plainLauncher, input }: ShellOptions): Promise<ShellRun> {
  let l: Awaited<ReturnType<Launcher>>;
  try {
    l = await launch(cmd, env);
  } catch (e) {
    return { code: 127, output: (e as Error).message };
  }
  try {
    return await spawnShell(l, { cwd, timeoutMs, signal, input });
  } finally {
    await l.cleanup();
  }
}

function spawnShell({ file: bin, args, env }: Awaited<ReturnType<Launcher>>, { cwd, timeoutMs, signal, input }: Omit<ShellOptions, 'env' | 'launch'>): Promise<ShellRun> {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    let output = '';
    let killed: ShellRun['killed'];
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { cwd, env, detached: !win, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return resolve({ code: 127, output: (e as Error).message });
    }
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {}); // a hook that does not read its input
      child.stdin.end(input);
    }
    const keep = (d: string): void => {
      output += d;
      if (output.length > 2 * KEEP_CHARS) output = output.slice(-KEEP_CHARS);
    };
    child.stdout!.setEncoding('utf8').on('data', keep);
    child.stderr!.setEncoding('utf8').on('data', keep);
    const killTree = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        if (win) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
        else process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    let grace: NodeJS.Timeout | undefined;
    const kill = (why: NonNullable<ShellRun['killed']>): void => {
      if (killed) return;
      killed = why;
      killTree('SIGTERM');
      grace = setTimeout(() => killTree('SIGKILL'), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => kill('timeout'), timeoutMs);
    const onAbort = (): void => kill('stopped');
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', (e) => keep(`${(e as NodeJS.ErrnoException).code === 'ENOENT' ? `${bin}: not found` : e.message}\n`));
    let done = false;
    let drain: NodeJS.Timeout | undefined;
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(drain);
      if (signal) signal.removeEventListener('abort', onAbort);
      // The shell is gone; anything it left in its group goes too.
      if (!win) killTree('SIGKILL');
      const note = killed === 'timeout' ? `\nkilled after ${Math.round(timeoutMs / 1000)}s` : killed === 'stopped' ? '\nstopped with the task' : '';
      resolve({ code: killed === 'timeout' ? 124 : killed === 'stopped' ? 130 : code ?? 1, output: output + note, ...(killed && { killed }) });
    };
    // The result is the shell's exit: a process it left in the background (`server &`) can hold the output open, and a
    // passing check would wait for it until its time ran out. What is still to be read gets a moment.
    child.on('exit', (code) => {
      drain = setTimeout(() => finish(code), DRAIN_MS);
    });
    child.on('close', (code) => finish(code));
  });
}

/** The checks of a repo that run: all but the ones turned off (`enabled: false`). */
const activeGates = (repo: RepoConfig): Gate[] => repo.gates.filter((g) => g.enabled !== false);

const lastRunsFile = (dir: string, repo: string): string => path.join(dir, `${slug(repo)}.last.json`);

/** How each check of a repo went the last time it ran, by its name (`rememberRuns`). */
async function lastRuns(dir: string, repo: string): Promise<Record<string, LastCheck>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.promises.readFile(lastRunsFile(dir, repo), 'utf8'));
  } catch {
    return {};
  }
  const out: Record<string, LastCheck> = {};
  for (const [gate, x] of Object.entries(isRecord(raw) ? raw : {})) {
    if (isRecord(x) && (x.status === 'pass' || x.status === 'fail') && typeof x.ms === 'number' && typeof x.at === 'string') out[gate] = { status: x.status, ms: x.ms, at: x.at };
  }
  return out;
}

/** Keeps how a run's checks went, for the Repos page: `dir` is the state's folder of the checks' logs. A skipped one keeps its last run. */
async function rememberRuns(dir: string, run: RepoGates): Promise<void> {
  const ran = run.results.filter((r): r is GateResult & { status: 'pass' | 'fail'; ms: number } => r.ms !== undefined && r.status !== 'skipped');
  if (!ran.length) return;
  const at = new Date().toISOString();
  const next = { ...(await lastRuns(dir, run.repo)), ...Object.fromEntries(ran.map((r) => [r.gate, { status: r.status, ms: r.ms, at }])) };
  await fs.promises.mkdir(dir, { recursive: true });
  await writeReplacing(lastRunsFile(dir, run.repo), `${JSON.stringify(next)}\n`);
}

/**
 * Runs a repo's gates. A repo without changes is skipped, and so is a gate whose `when` prefix matches
 * no changed file (unless `force`). Logs go to `logDir`. `onGate(name)` reports progress. `signal` stops the gate
 * that runs and skips the rest.
 */
interface GatesArgs {
  repo: RepoConfig;
  dir: string;
  logDir: string;
  timeoutMs?: number;
  force?: boolean | undefined;
  onGate?: ((name: string) => void) | undefined;
  signal?: AbortSignal | undefined;
  /** The sandbox the gates run in (`Engine.sandboxFor`); none: they run plainly. */
  launch?: Launcher | undefined;
  /** `policy.checkEnv`: credential-like variables the gates keep. */
  keepEnv?: string[] | undefined;
  /** What the repo's services give its checks while they run (a database's URL). */
  env?: Record<string, string> | undefined;
}

/**
 * Whether a changed file is what a check's `when` names, from the repo's root: that file, or a file in that folder
 * (`src/` and `src` alike, `./src/` too), never one that only starts the same (`src-legacy/`).
 */
function changedUnder(file: string, when: string): boolean {
  const w = when.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  return w === '' || w === '.' || file === w || file.startsWith(`${w}/`);
}

async function runGates({ repo, dir, logDir, timeoutMs = 15 * 60000, force = false, onGate, signal, launch, keepEnv, env = {} }: GatesArgs): Promise<RepoGates> {
  const git = new GitRepo(dir);
  if (!(await git.isRepo())) {
    return { repo: repo.name, status: 'fail', results: [{ repo: repo.name, gate: '(repo)', status: 'fail' }], summary: `FAIL ${repo.name}: not a git repo at ${dir}` };
  }
  const gates = activeGates(repo);
  if (gates.length === 0) return { repo: repo.name, status: 'skipped', results: [], summary: `SKIP ${repo.name}: no gates configured` };

  const changed = await git.changedFiles(repo.baseBranch);
  if (changed.length === 0 && !force) return { repo: repo.name, status: 'skipped', results: [], summary: `SKIP ${repo.name}: no changes` };

  await fs.promises.mkdir(logDir, { recursive: true });
  // Logs are written by this process, outside the sandbox: a folder an agent turned into a link would lead them elsewhere.
  for (const d of [logDir, path.dirname(logDir)]) {
    if ((await fs.promises.lstat(d)).isSymbolicLink()) throw new Error(`${d} is a link; the checks' logs are not written through it`);
  }
  const results: GateResult[] = [];
  const lines: string[] = [];
  for (const gate of gates) {
    if (signal && signal.aborted) {
      results.push({ repo: repo.name, gate: gate.name, status: 'skipped' });
      lines.push(`SKIP ${repo.name} ${gate.name}: the task was stopped`);
      continue;
    }
    if (!force && gate.when && !changed.some((f) => changedUnder(f, gate.when!))) {
      results.push({ repo: repo.name, gate: gate.name, status: 'skipped' });
      lines.push(`SKIP ${repo.name} ${gate.name}: nothing under ${gate.when}`);
      continue;
    }
    if (onGate) onGate(gate.name);
    const cwd = path.join(dir, gate.dir ?? '.');
    // A check that cannot start is the config's to fix, not the agent's: it goes to you.
    const problem = await cwdProblem(dir, cwd);
    if (problem) {
      results.push({ repo: repo.name, gate: gate.name, status: 'fail', unfixable: problem });
      lines.push(`FAIL ${repo.name} ${gate.name}: ${problem} (fix the check in the config)`);
      continue;
    }
    const started = Date.now();
    // A check's own time limit (`timeout`, in seconds) over the default: an integration suite may need longer.
    const limitMs = gate.timeout ? gate.timeout * 1000 : timeoutMs;
    const r = await runShell(gate.cmd, { cwd, timeoutMs: limitMs, env: { ...withoutCredentials(getChildEnv(), keepEnv), ...env, ...PLAIN_ENV }, signal, launch });
    const ms = Date.now() - started;
    const log = path.join(logDir, `${slug(repo.name)}.${slug(gate.name)}.log`);
    const refused = launch !== undefined && r.code !== 0 ? sandboxRefusal(r.output) : null;
    const hint = refused ? `\n${SANDBOX_HINTS[refused]}` : '';
    const output = plain(r.output) + hint;
    await writeReplacing(log, `$ (cd ${path.relative(dir, cwd) || '.'} && ${gate.cmd})\n${output}\nexit ${r.code}\n`);
    if (r.code === 0) {
      results.push({ repo: repo.name, gate: gate.name, status: 'pass', log, ms });
      lines.push(`PASS ${repo.name} ${gate.name}`);
    } else {
      const tail = tailOf(output);
      // Out of time is not an error an agent can fix by changing code (a slow suite, a hung service), nor is a local port
      // or Docker the sandbox refuses: it goes to you.
      const unfixable = r.killed === 'timeout' ? `it ran out of its ${Math.round(limitMs / 1000)}s (a longer one is its timeout, in seconds)` : refused === 'localPort' ? 'the sandbox refused a test a local port (policy.localPorts)' : refused === 'docker' ? 'the sandbox gives a test no Docker: name the services it needs on the repo (repos.<name>.services in config.yaml), or start them yourself (Settings → Safety: local ports, variables checks get)' : undefined;
      results.push({ repo: repo.name, gate: gate.name, status: 'fail', log, ms, tail, ...(unfixable && { unfixable }), ...(refused === 'localPort' && { needsLocalPorts: true as const }) });
      lines.push(`FAIL ${repo.name} ${gate.name} (exit ${r.code}; cd ${repo.name}/${gate.dir ?? '.'} && ${gate.cmd}) log: ${log}\n${tail.split('\n').map((l) => `    ${l}`).join('\n')}`);
    }
  }
  const status = results.some((r) => r.status === 'fail') ? 'fail' : results.some((r) => r.status === 'pass') ? 'pass' : 'skipped';
  return { repo: repo.name, status, results, summary: lines.join('\n') };
}

export type { GateResult, RepoGates };
interface GateLine extends GateCheck {
  cmd?: string;
  log?: string;
  output: string;
}

/** The checks a `gates_ran` event tells of, from its summary: `runGates` writes a line for each, a red one's output indented under it. */
function gateLines(summary: string): GateLine[] {
  const out: GateLine[] = [];
  for (const line of summary.split('\n')) {
    const m = /^(PASS|FAIL|SKIP) (\S+) (.+)$/.exec(line);
    if (!m) {
      const red = out[out.length - 1];
      if (red && !red.ok) red.output += `${red.output && '\n'}${line.replace(/^ {4}/, '')}`;
      continue;
    }
    const [repo, rest] = [m[2]!, m[3]!];
    if (m[1] === 'SKIP') continue;
    const ran = /^(.+?) \(exit [^;]*; cd \S+ && (.*)\) log: (.+)$/.exec(rest);
    // What kept the services of a repo from starting is in the line itself.
    const services = /^services: (.+)$/.exec(rest);
    out.push({ repo, name: ran ? ran[1]! : services ? 'services' : rest, ok: m[1] === 'PASS', output: services ? services[1]! : '', ...(ran && { cmd: ran[2]!, log: ran[3]! }) });
  }
  return out;
}

/** How each check went the last time a task's steps ran it, from the summaries of their runs. */
function checksOf(summaries: readonly string[]): GateCheck[] {
  const last = new Map<string, GateCheck>();
  for (const { repo, name, ok } of summaries.flatMap(gateLines)) last.set(`${repo} ${name}`, { repo, name, ok });
  return [...last.values()];
}

/** Each try of a step at its checks: what passed, and what stayed red with its output. A try run again counts once. */
function gateTries(runs: readonly { attempt: number; summary: string }[]): GateTry[] {
  const tries = new Map<number, GateTry>();
  for (const { attempt, summary } of runs) {
    const lines = gateLines(summary);
    tries.set(attempt, { attempt, passed: lines.filter((l) => l.ok).map((l) => l.name), red: lines.filter((l) => !l.ok).map(({ ok: _ok, ...l }) => l) });
  }
  return [...tries.values()];
}

export { activeGates, checksOf, gateTries, changedUnder, lastRuns, plain, PLAIN_ENV, rememberRuns, runGates, runShell, sandboxNote, tailOf, withoutCredentials };
