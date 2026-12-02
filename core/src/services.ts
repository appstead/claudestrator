// A repo's services (config.ts: repos.<name>.services): the database or Redis its checks need, started outside the
// sandbox before the checks, waited for until they are ready, shared by the tasks that need them, and stopped once
// none does. What runs outside the sandbox is what you approved: a service the project's config names (a commit can
// change it), or one whose files the agents changed, waits for your yes to exactly that command with those files.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { spawn } from 'child_process';
import { shellCommand } from './sandbox';
import type { ServiceConfig } from './types';

/** Output kept per service, for the ready check and its log: the end of it. */
const KEEP_CHARS = 256 * 1024;
/** How long `stop` gets, and how long a process group gets after SIGTERM. */
const STOP_MS = 60000;
const KILL_GRACE_MS = 3000;
const PORT_EVERY_MS = 250;

/** A started service process, as the manager sees it: its output so far, its exit, and how to end it. */
interface ServiceProc {
  output(): string;
  onOutput(fn: () => void): void;
  /** Resolves with its exit code once it ended. */
  exited: Promise<number | null>;
  /** Ends its whole process group: SIGTERM, then SIGKILL after a grace. */
  kill(): Promise<void>;
}

/** The edges a service needs (a test passes fakes): starting a shell command, a connection to a local port, a log. */
interface ServiceRunner {
  start(o: { cmd: string; cwd: string; env: NodeJS.ProcessEnv }): ServiceProc;
  /** Runs a command to its end (a service's `stop`), with a time limit. */
  run(o: { cmd: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<void>;
  connect(port: number): Promise<boolean>;
}

interface StartShellArgs {
  cmd: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** The runner on this machine: a shell in a process group of its own, as the checks get, but outside the sandbox. */
function processRunner(): ServiceRunner {
  const win = process.platform === 'win32';
  const startShell = ({ cmd, cwd, env }: StartShellArgs) => {
    // shellCommand is async only for finding bash once; the first service waits for it.
    return shellCommand(cmd).then(([file, args]) => spawn(file, args, { cwd, env, detached: !win, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }));
  };
  const killGroup = (pid: number | undefined, sig: NodeJS.Signals): void => {
    if (pid === undefined) return;
    try {
      if (win) spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      else process.kill(-pid, sig);
    } catch {
      // already gone
    }
  };
  return {
    start({ cmd, cwd, env }) {
      let out = '';
      const listeners = new Set<() => void>();
      const keep = (d: string): void => {
        out += d;
        if (out.length > 2 * KEEP_CHARS) out = out.slice(-KEEP_CHARS);
        for (const fn of listeners) fn();
      };
      let pid: number | undefined;
      const exited = startShell({ cmd, cwd, env }).then(
        (child) =>
          new Promise<number | null>((resolve) => {
            pid = child.pid;
            child.stdout!.setEncoding('utf8').on('data', keep);
            child.stderr!.setEncoding('utf8').on('data', keep);
            child.on('error', (e) => keep(`${e.message}\n`));
            child.on('close', (code) => resolve(code));
          }),
        (e: Error) => (keep(`${e.message}\n`), 127)
      );
      return {
        output: () => out,
        onOutput: (fn) => void listeners.add(fn),
        exited,
        async kill() {
          killGroup(pid, 'SIGTERM');
          const gone = await Promise.race([exited.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), KILL_GRACE_MS))]);
          // What the shell left in its group goes too, also once the shell itself has ended.
          killGroup(pid, 'SIGKILL');
          if (!gone) await exited;
        },
      };
    },
    async run({ cmd, cwd, env, timeoutMs }) {
      const child = await startShell({ cmd, cwd, env });
      child.stdout!.resume();
      child.stderr!.resume();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => (killGroup(child.pid, 'SIGKILL'), resolve()), timeoutMs);
        child.on('close', () => (clearTimeout(timer), resolve()));
        child.on('error', () => (clearTimeout(timer), resolve()));
      });
    },
    connect: (port) =>
      new Promise<boolean>((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port });
        const done = (ok: boolean): void => {
          socket.destroy();
          resolve(ok);
        };
        socket.setTimeout(1000, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
      }),
  };
}

/** A service's definition as it runs: what a change of makes it another one (and its approval another). */
const definitionOf = (repo: string, s: ServiceConfig): string => JSON.stringify({ repo, name: s.name, run: s.run, stop: s.stop ?? null, ready: s.ready });

interface ApprovalHashArgs {
  repo: string;
  s: ServiceConfig;
  inputs: Record<string, string | null>;
}

/** What an approval is for: the definition, and the text of each of its files as the checkout has them now. */
function approvalHash({ repo, s, inputs }: ApprovalHashArgs): string {
  const files = Object.keys(inputs).sort().map((f) => [f, inputs[f]]);
  return crypto.createHash('sha256').update(JSON.stringify({ definition: definitionOf(repo, s), files })).digest('hex');
}

/** Why a service waits for your yes, or null when it may run as it is. */
function approvalNeeded({ service, changedInputs, approved }: { service: ServiceConfig; changedInputs: string[]; approved: boolean }): string | null {
  if (approved) return null;
  if (changedInputs.length) return `the agents changed ${changedInputs.join(', ')}, which it reads`;
  if (service.from === 'project') return "the project's config names it, and a commit can change what it runs";
  return null;
}

/** Your approvals, per workspace, in your own Claudestrator folder: never in the project, which a commit can change. */
class ServiceApprovals {
  constructor(
    private readonly file: string,
    private readonly workspace: string
  ) {}

  private async read(): Promise<Record<string, string[]>> {
    try {
      const data: unknown = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
      if (typeof data !== 'object' || data === null || Array.isArray(data)) return {};
      return Object.fromEntries(Object.entries(data as Record<string, unknown>).map(([k, v]) => [k, Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []]));
    } catch {
      return {};
    }
  }

  async has(hash: string): Promise<boolean> {
    return ((await this.read())[this.workspace] ?? []).includes(hash);
  }

  /** Keeps the 200 newest per workspace. */
  async add(hash: string): Promise<void> {
    const all = await this.read();
    const mine = (all[this.workspace] ?? []).filter((h) => h !== hash);
    all[this.workspace] = [...mine, hash].slice(-200);
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    await fs.promises.rename(tmp, this.file);
  }
}

type ServiceState = 'starting' | 'ready' | 'failed';

interface Instance {
  key: string;
  repo: string;
  service: ServiceConfig;
  dir: string;
  env: NodeJS.ProcessEnv;
  proc: ServiceProc;
  state: ServiceState;
  ready: Promise<string | null>;
  users: Set<string>;
  log: string;
}

/** A service as the dashboard lists it. */
interface ServiceStatus {
  repo: string;
  name: string;
  state: ServiceState;
  /** The tasks it runs for. */
  users: string[];
  log: string;
}

/** The longest pattern of `ready.log` that is read as a regular expression, and the part of a line it is run on. */
const READY_REGEX_MAX = 200;
const READY_LINE_MAX = 2048;

/**
 * Whether a `ready.log` pattern is a regular expression that cannot take exponential time: short, valid, with no
 * back-reference, at most two unbounded repeats, and no quantifier on a group that has a quantifier or an alternative
 * inside (`(a+)+`, `(a|aa)*`).
 * It is a rough test that refuses more than it must; what it refuses is still matched as plain text.
 */
function safeRegex(pattern: string): RegExp | null {
  if (pattern.length > READY_REGEX_MAX || /\\[1-9k]/.test(pattern)) return null;
  // A group, with what is inside it that repeats or chooses, followed by a quantifier.
  if (/\((?:[^()\\]|\\.)*(?:[+*]|\{[\d,]*\}|\|)(?:[^()\\]|\\.)*\)(?:[+*]|\{[\d,]*\})/.test(pattern)) return null;
  // Time grows with the line's length to the power of the unbounded repeats in it (`a.*b.*c.*d`).
  if ((pattern.replace(/\\./g, '').match(/[+*]|\{\d+,\}/g) ?? []).length > 2) return null;
  // Lookaheads and nested groups are not worth the doubt.
  if (/\((?:[^()\\]|\\.)*\(/.test(pattern)) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

/**
 * What a service's `ready.log` says, as a test of one line of its output. A project's config is not trusted to run an
 * expensive regular expression on the engine's event loop for every line a service prints: the pattern is first a plain
 * substring of the line (`listening on`, which is what almost every one is), and also a regular expression when
 * `safeRegex` accepts it (`ready in \d+ms`). One that is not accepted (invalid, long, `(a+)+`) is only the substring;
 * a long line is cut before it is tested.
 */
function readyLineMatcher(pattern: string): (line: string) => boolean {
  const re = safeRegex(pattern);
  return (line) => {
    const head = line.length > READY_LINE_MAX ? line.slice(0, READY_LINE_MAX) : line;
    return head.includes(pattern) || (re !== null && re.test(head));
  };
}

/**
 * Whether a service is ready, or why it is not: its port takes a connection, or its output has printed the line, in
 * time; it ended before, or the time ran out. Shared by the tasks that wait for it: no one task's Stop ends it.
 */
async function waitReady({ proc, service, runner }: { proc: ServiceProc; service: ServiceConfig; runner: ServiceRunner }): Promise<string | null> {
  const deadline = Date.now() + service.timeout * 1000;
  let exited: number | null | undefined;
  void proc.exited.then((code) => (exited = code));
  const ready = service.ready;
  if ('log' in ready) {
    const matches = readyLineMatcher(ready.log);
    const seen = (): boolean => proc.output().split(/\r?\n/).some(matches);
    if (seen()) return null;
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(`it printed no line like /${ready.log}/ in ${service.timeout}s`), Math.max(0, deadline - Date.now()));
      proc.onOutput(() => seen() && (clearTimeout(timer), resolve(null)));
      void proc.exited.then((code) => (clearTimeout(timer), resolve(seen() ? null : `it ended (exit ${code}) before it printed a line like /${ready.log}/`)));
    });
  }
  for (;;) {
    if (await runner.connect(ready.port)) return null;
    if (exited !== undefined) return `it ended (exit ${exited}) before port ${ready.port} took a connection`;
    if (Date.now() >= deadline) return `port ${ready.port} took no connection in ${service.timeout}s`;
    await new Promise((r) => setTimeout(r, PORT_EVERY_MS));
  }
}

/** The tail of a service's output, for what you read when it did not start. */
const tail = (text: string, lines = 20): string => text.trimEnd().split(/\r?\n/).slice(-lines).join('\n');

/**
 * The services that run now, by what they run: one instance per definition, shared by every task that needs it (two
 * tasks in worktrees would otherwise start two databases on one port), stopped once the last one lets go.
 */
class Services {
  private readonly byKey = new Map<string, Instance>();
  /** Services being started, by what they run: the folder for their log is made first. */
  private readonly starting = new Map<string, Promise<Instance>>();

  constructor(private readonly deps: { runner: ServiceRunner; logDir: string; env: () => NodeJS.ProcessEnv }) {}

  /**
   * Starts the service for the task, or joins the one that runs, and waits until it is ready. Null when it is; else
   * why not, with the end of its output. A service that did not start is not kept.
   */
  async acquire({ taskId, repo, dir, service, signal }: { taskId: string; repo: string; dir: string; service: ServiceConfig; signal?: AbortSignal | undefined }): Promise<string | null> {
    const key = definitionOf(repo, service);
    // Two tasks that ask at once share one start: the second must not find none yet and start another.
    const x = this.byKey.get(key) ?? (await (this.starting.get(key) ?? this.start({ key, repo, dir, service })));
    x.users.add(taskId);
    // This task stopped while it waited: it lets go, and the service goes on for the others that wait for it.
    const stopped = new Promise<string>((resolve) => {
      if (signal?.aborted) resolve('the task was stopped');
      signal?.addEventListener('abort', () => resolve('the task was stopped'), { once: true });
    });
    const why = await Promise.race([x.ready, stopped]);
    await fs.promises.writeFile(x.log, x.proc.output()).catch(() => undefined);
    if (!why) return null;
    x.users.delete(taskId);
    // One that did not start goes; one this task left goes when no one else needs it.
    if (this.byKey.get(key) === x && (x.state === 'failed' || !x.users.size)) await this.end(x);
    return `${why}\n${tail(x.proc.output())}`.trimEnd();
  }

  /** Starts one, kept by what it runs: from the moment it is asked for until it ends. */
  private start({ key, repo, dir, service }: { key: string; repo: string; dir: string; service: ServiceConfig }): Promise<Instance> {
    const run = (async (): Promise<Instance> => {
      try {
        await fs.promises.mkdir(this.deps.logDir, { recursive: true });
        const log = path.join(this.deps.logDir, `${repo}.${service.name}.log`.replace(/[^A-Za-z0-9._-]+/g, '_'));
        const env = this.deps.env();
        const proc = this.deps.runner.start({ cmd: service.run, cwd: dir, env });
        const started: Instance = { key, repo, service, dir, env, proc, state: 'starting', ready: Promise.resolve(null), users: new Set(), log };
        started.ready = waitReady({ proc, service, runner: this.deps.runner }).then((why) => ((started.state = why ? 'failed' : 'ready'), why));
        // When it ends by itself, it no longer runs for anyone.
        void proc.exited.then(() => this.byKey.get(key) === started && this.byKey.delete(key));
        this.byKey.set(key, started);
        return started;
      } finally {
        this.starting.delete(key);
      }
    })();
    this.starting.set(key, run);
    return run;
  }

  /** The task no longer needs its services: each that no other task needs stops. */
  async release(taskId: string): Promise<void> {
    await Promise.all(
      [...this.byKey.values()].map(async (x) => {
        if (!x.users.delete(taskId) || x.users.size) return;
        await this.end(x);
      })
    );
  }

  /** Every service stops (the window closes). */
  async stopAll(): Promise<void> {
    // One being started is waited for, so it is stopped too rather than left running.
    await Promise.all([...this.starting.values()].map((p) => p.catch(() => undefined)));
    await Promise.all([...this.byKey.values()].map((x) => this.end(x)));
  }

  status(): ServiceStatus[] {
    return [...this.byKey.values()].map((x) => ({ repo: x.repo, name: x.service.name, state: x.state, users: [...x.users], log: x.log }));
  }

  /** Its `stop` first (`docker compose down`), then its process group; its output into its log. */
  private async end(x: Instance): Promise<void> {
    this.byKey.delete(x.key);
    if (x.service.stop) await this.deps.runner.run({ cmd: x.service.stop, cwd: x.dir, env: x.env, timeoutMs: STOP_MS }).catch(() => undefined);
    await x.proc.kill();
    await fs.promises.writeFile(x.log, x.proc.output()).catch(() => undefined);
  }
}

export type { ServiceProc, ServiceRunner, ServiceState, ServiceStatus };
export { readyLineMatcher, Services, ServiceApprovals, approvalHash, approvalNeeded, processRunner, waitReady };
