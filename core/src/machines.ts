// Your other machines (`~/.claudestrator/machines.yaml`): over ssh, the background engine of a workspace folder there,
// started if none runs (`claudestrator daemon ensure --print`), its socket forwarded to one here, and the engine's
// protocol over it. Their tasks, the questions they wait at, and Answer, Stop and Resume. Each machine connects, fails
// and tries again on its own: one that is down holds no other back. Its token stays in memory.
import { execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';

import { openConnection, type Connection } from './daemon/client';
import { DAEMON_PROTOCOL, type DaemonCalls } from './daemon/protocol';
import type { TaskLine } from './terminal';
import type { MachineTask, MachineView } from './wire';
import type { Offer } from './handoff-offer';

export type { MachineTask, MachineView };

export interface MachineConfig {
  /** How the dashboard names it; one per machine. */
  name: string;
  /** Its host as ssh knows it: an alias of ~/.ssh/config, or user@host. */
  ssh: string;
  /** The workspace folder there: absolute, or from its home (~/…). */
  workspace: string;
  /** Its `claudestrator` command (Install the Command-Line Tool there). */
  cli: string;
}

/** A machine as the page gives it: without a `cli`, it keeps the one it has. */
export type MachineEdit = Omit<MachineConfig, 'cli'> & { cli?: string };

export const DEFAULT_CLI = '~/.local/bin/claudestrator';

/** Where the machines are listed. */
export const machinesFile = (home: string): string => path.join(home, '.claudestrator', 'machines.yaml');
const NAME = /^[\w .-]{1,40}$/;
/** What ssh takes as a host and never as an option. */
const HOST = /^[A-Za-z0-9_][\w.@:-]*$/;

/** machines.yaml (`machines: [{ name, ssh, workspace, cli? }]`), narrowed; what is wrong in it, by machine. */
export function parseMachines(text: string): { machines: MachineConfig[]; errors: string[] } {
  let doc: unknown;
  try {
    doc = YAML.parse(text);
  } catch (e) {
    return { machines: [], errors: [`machines.yaml is not YAML: ${(e as Error).message}`] };
  }
  const list = typeof doc === 'object' && doc !== null ? (doc as { machines?: unknown }).machines : undefined;
  if (list === undefined || list === null) return { machines: [], errors: [] };
  if (!Array.isArray(list)) return { machines: [], errors: ['machines: a list of { name, ssh, workspace }'] };
  const machines: MachineConfig[] = [];
  const errors: string[] = [];
  list.forEach((m: unknown, i) => {
    const o = typeof m === 'object' && m !== null ? (m as Record<string, unknown>) : {};
    const str = (k: string): string => (typeof o[k] === 'string' ? (o[k] as string).trim() : '');
    const name = str('name');
    const where = name || `machine ${i + 1}`;
    if (!NAME.test(name)) return void errors.push(`${where}: name is letters, digits, spaces, dots and dashes, up to 40`);
    if (machines.some((x) => x.name === name)) return void errors.push(`${name}: named twice`);
    if (!HOST.test(str('ssh'))) return void errors.push(`${name}: ssh is a host of ~/.ssh/config or user@host`);
    const workspace = str('workspace');
    if (!workspace.startsWith('/') && !workspace.startsWith('~/')) return void errors.push(`${name}: workspace is an absolute path, or one from ~/`);
    const cli = str('cli') || DEFAULT_CLI;
    if (!cli.startsWith('/') && !cli.startsWith('~/')) return void errors.push(`${name}: cli is an absolute path, or one from ~/`);
    machines.push({ name, ssh: str('ssh'), workspace, cli });
  });
  return { machines, errors };
}

/**
 * machines.yaml with one more machine, or one changed (`name` as it has it) or without it (`machine` null): the rest of
 * the file, comments and mistakes included, stays as you wrote it. What would not be read back is an error.
 */
export function editMachines(text: string, { name, machine }: { name: string; machine: MachineEdit | null }): string {
  const doc = YAML.parseDocument(text);
  if (doc.errors[0]) throw new Error(`machines.yaml is not YAML: ${doc.errors[0].message}`);
  if (doc.contents !== null && !YAML.isMap(doc.contents)) throw new Error('machines.yaml does not hold a list of machines');
  const before = doc.get('machines');
  if (before !== undefined && before !== null && !YAML.isSeq(before)) throw new Error('machines.yaml: machines is not a list');
  const list = YAML.isSeq(before) ? before : new YAML.YAMLSeq();
  if (list !== before) doc.set('machines', list);
  const at = list.items.findIndex((m) => YAML.isMap(m) && m.get('name') === name);
  if (!machine) {
    if (at === -1) throw new Error(`no machine named ${name}`);
    list.delete(at);
    return doc.toString();
  }
  const item = at === -1 ? doc.createNode({}) : (list.items[at] as YAML.YAMLMap);
  for (const key of ['name', 'ssh', 'workspace'] as const) item.set(key, machine[key]);
  if (machine.cli) item.set('cli', machine.cli);
  if (at === -1) list.add(item);
  const out = doc.toString();
  const read = parseMachines(out);
  if (!read.machines.some((m) => m.name === machine.name && m.ssh === machine.ssh)) throw new Error(read.errors.find((e) => e.startsWith(`${machine.name || 'machine'}`)) ?? read.errors.at(-1) ?? 'That machine cannot be read back');
  return out;
}

/** A path for the machine's shell: `~/` stays its home, the rest is quoted. */
export const remotePath = (p: string): string => (p.startsWith('~/') ? `"$HOME"/${shq(p.slice(2))}` : shq(p));
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The command that starts the machine's engine and prints how to reach it. */
export const ensureCommand = (m: MachineConfig): string => `${remotePath(m.cli)} daemon ensure --print --workspace ${remotePath(m.workspace)}`;

/** A socket forwarded to the machine's, while ssh runs. */
export interface Forward {
  /** Settles once the local socket takes connections; fails when ssh ends first. */
  ready: Promise<void>;
  onExit(fn: (why: string) => void): void;
  close(): void;
}

/** How ssh is run; tests pass a fake that runs the command line here. */
export interface Ssh {
  run(host: string, command: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }>;
  forward(host: string, local: string, remote: string): Forward;
}

export interface Clock {
  now(): number;
  /** Calls `fn` after `ms`; the function returned cancels it. */
  later(fn: () => void, ms: number): () => void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  later: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return () => clearTimeout(t);
  },
};

/** OpenSSH: never a password prompt (there is no terminal), and a dead link noticed within a minute. */
/** What a machine says when its connection closes: the ssh link dropped, or its engine stopped. */
const CONNECTION_CLOSED = 'the connection to its engine closed: the ssh link dropped, or the engine stopped';

export const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];

export function sshProcess(): Ssh {
  return {
    run: (host, command, timeoutMs) =>
      new Promise((resolve) => {
        execFile('ssh', [...SSH_OPTIONS, '--', host, command], { timeout: timeoutMs, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
          const code = e ? (typeof (e as { code?: unknown }).code === 'number' ? ((e as { code: number }).code) : null) : 0;
          resolve({ code, stdout, stderr: stderr || (e && code === null ? e.message : '') });
        });
      }),
    forward(host, local, remote) {
      const child = spawn('ssh', [...SSH_OPTIONS, '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'StreamLocalBindUnlink=yes', '-L', `${local}:${remote}`, '--', host], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      let ended: string | null = null;
      const exits: ((why: string) => void)[] = [];
      child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
      const end = (why: string): void => {
        if (ended !== null) return;
        ended = why;
        exits.forEach((fn) => fn(why));
      };
      child.on('exit', (code) => end(stderr.trim().split('\n').pop() || `ssh ended (${code})`));
      child.on('error', (e) => end(e.message));
      const ready = (async () => {
        for (let i = 0; i < 150 && ended === null; i++) {
          if (await fs.promises.stat(local).then((s) => s.isSocket(), () => false)) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(ended ?? 'the forwarded socket did not appear in 15 s');
      })();
      return { ready, onExit: (fn) => void (ended === null ? exits.push(fn) : fn(ended)), close: () => void child.kill() };
    },
  };
}

/** Trying again after a failure: from this long, doubling, up to the cap; once connected, from the start again. */
const RETRY_MS = 2000;
const RETRY_MAX_MS = 5 * 60_000;
/** How often a connected machine's tasks are read again besides its pushes. */
const REFRESH_MS = 15_000;
const ENSURE_MS = 60_000;
/** How many of a machine's tasks the dashboard lists, newest first. */
const LIST_MAX = 30;

interface Reach {
  socket: string;
  token: string;
  protocol: number;
}

function parseReach(stdout: string): Reach | string {
  let v: unknown;
  try {
    v = JSON.parse(stdout.trim().split('\n').pop() ?? '');
  } catch {
    return 'its claudestrator printed no engine to reach';
  }
  const o = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  if (typeof o.socket !== 'string' || typeof o.token !== 'string' || typeof o.protocol !== 'number') return 'its claudestrator printed no engine to reach';
  return { socket: o.socket, token: o.token, protocol: o.protocol };
}

class Machine {
  view: MachineView;
  #conn: Connection | null = null;
  #forward: Forward | null = null;
  /** The next try after a failure, and the next read of a connected machine's tasks: apart, so neither cancels the other. */
  #retry: (() => void) | null = null;
  #reread: (() => void) | null = null;
  #retryMs = RETRY_MS;
  #closed = false;

  constructor(
    readonly config: MachineConfig,
    private readonly deps: { ssh: Ssh; clock: Clock; socketDir: string; changed: () => void }
  ) {
    this.view = { name: config.name, ssh: config.ssh, workspace: config.workspace, state: 'connecting', error: null, retryAt: null, tasks: [] };
    void this.#connect();
  }

  /** Answers, stops or resumes one of its tasks; its list is read again after. */
  async act<M extends 'answer' | 'stop' | 'resume' | 'offer'>(method: M, params: DaemonCalls[M]['params']): Promise<DaemonCalls[M]['value']> {
    if (!this.#conn) throw new Error(`${this.config.name} is not connected`);
    try {
      return await this.#conn.call(method, params);
    } finally {
      void this.#refresh();
    }
  }

  close(): void {
    this.#closed = true;
    this.#retry?.();
    this.#reread?.();
    this.#drop();
  }

  #set(patch: Partial<MachineView>): void {
    this.view = { ...this.view, ...patch };
    this.deps.changed();
  }

  #drop(): void {
    const conn = this.#conn;
    this.#conn = null;
    conn?.close();
    this.#forward?.close();
    this.#forward = null;
  }

  /** Down: says why, and tries again later, each time later, up to the cap. */
  #fail(why: string): void {
    if (this.#closed) return this.#drop();
    this.#drop();
    const wait = this.#retryMs;
    this.#retryMs = Math.min(this.#retryMs * 2, RETRY_MAX_MS);
    this.#reread?.();
    this.#retry?.();
    this.#retry = this.deps.clock.later(() => void this.#connect(), wait);
    this.#set({ state: 'unreachable', error: why, retryAt: this.deps.clock.now() + wait });
  }

  async #connect(): Promise<void> {
    if (this.#closed) return;
    const { ssh, socketDir } = this.deps;
    const m = this.config;
    this.#set({ state: 'connecting', retryAt: null });
    // Closed while this waited (machines.yaml changed under a connection being made): nothing of it is kept open.
    const closed = (): boolean => {
      if (this.#closed) this.#drop();
      return this.#closed;
    };
    try {
      const r = await ssh.run(m.ssh, ensureCommand(m), ENSURE_MS);
      if (closed()) return;
      if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || `ssh ended with ${r.code}`);
      const reach = parseReach(r.stdout);
      if (typeof reach === 'string') throw new Error(reach);
      if (reach.protocol !== DAEMON_PROTOCOL) throw new Error(`its claudestrator speaks protocol ${reach.protocol}, this one ${DAEMON_PROTOCOL}: update one of them`);
      await fs.promises.mkdir(socketDir, { recursive: true, mode: 0o700 });
      const local = path.join(socketDir, `${crypto.createHash('sha256').update(m.name).digest('hex').slice(0, 12)}.sock`);
      await fs.promises.rm(local, { force: true });
      if (closed()) return;
      const forward = ssh.forward(m.ssh, local, reach.socket);
      this.#forward = forward;
      forward.onExit((why) => this.#forward === forward && this.#fail(`the ssh link ended: ${why}`));
      await forward.ready;
      if (closed()) return;
      const conn = await openConnection({ socket: local, token: reach.token, client: 'cli', onPush: () => void this.#refresh() });
      this.#conn = conn;
      if (closed()) return;
      // Seen from here, a dropped ssh link and an engine that stopped look the same: the connection closes, often before
      // ssh itself has ended and could say why.
      conn.onClose(() => this.#conn === conn && this.#fail(CONNECTION_CLOSED));
      this.#retryMs = RETRY_MS;
      await this.#refresh();
    } catch (e) {
      this.#fail((e as Error).message);
    }
  }

  /** Reads its tasks again, with the question of each that waits; then again in a while. */
  async #refresh(): Promise<void> {
    const conn = this.#conn;
    if (!conn || this.#closed) return;
    try {
      const lines: TaskLine[] = (await conn.call('tasks', {})).slice(0, LIST_MAX);
      const tasks = await Promise.all(
        lines.map(async (t): Promise<MachineTask> => {
          const report = t.state === 'waiting' ? await conn.call('task', { taskId: t.taskId }).catch(() => null) : null;
          return { taskId: t.taskId, title: t.title, status: t.status, state: t.state, updatedAt: t.updatedAt, checkpoint: report ? report.checkpoint : null, offeredTo: typeof t.offeredTo === 'string' && t.offeredTo ? t.offeredTo : null };
        })
      );
      if (this.#conn !== conn) return;
      this.#set({ state: 'connected', error: null, tasks });
    } catch (e) {
      if (this.#conn !== conn) return; // gone meanwhile: its failure tries again
      this.#set({ error: `its tasks were not read: ${(e as Error).message}` });
    }
    this.#reread?.();
    this.#reread = this.deps.clock.later(() => void this.#refresh(), REFRESH_MS);
  }
}

interface MachinesArgs {
  ssh: Ssh;
  clock: Clock;
  /** Where the forwarded sockets go: a folder of yours, 0700. */
  socketDir: string;
  /** A machine's state or tasks changed. */
  onChange: () => void;
}

export class Machines {
  readonly #args: MachinesArgs;
  readonly #machines = new Map<string, Machine>();

  constructor(args: MachinesArgs) {
    this.#args = args;
  }

  /** The machines as the config has them now: new ones connect, removed or changed ones disconnect. */
  set(configs: readonly MachineConfig[]): void {
    for (const [name, m] of this.#machines) {
      const now = configs.find((c) => c.name === name);
      if (!now || JSON.stringify(now) !== JSON.stringify(m.config)) {
        m.close();
        this.#machines.delete(name);
      }
    }
    for (const c of configs) if (!this.#machines.has(c.name)) this.#machines.set(c.name, new Machine(c, { ...this.#args, changed: this.#args.onChange }));
    this.#args.onChange();
  }

  list(): MachineView[] {
    return [...this.#machines.values()].map((m) => m.view);
  }

  /** How a machine is reached, as the config has it. */
  config(name: string): MachineConfig {
    return this.#machine(name).config;
  }

  /** The ssh the machines are reached with. */
  get ssh(): Ssh {
    return this.#args.ssh;
  }

  #machine(name: string): Machine {
    const m = this.#machines.get(name);
    if (!m) throw new Error(`no machine named ${name}`);
    return m;
  }

  /** `at` and `confirmed` as BridgeOps.answer takes them: the person's yes, and the question they gave it to. */
  async answer({ machine, taskId, option, feedback, at, confirmed }: { machine: string; taskId: string; option: string; feedback?: string; at?: string; confirmed?: boolean }): Promise<void> {
    await this.#machine(machine).act('answer', { taskId, option, ...(feedback && { feedback }), ...(at && { at }), ...(confirmed && { confirmed }) });
  }

  async stop(machine: string, taskId: string): Promise<void> {
    await this.#machine(machine).act('stop', { taskId });
  }

  async resume(machine: string, taskId: string): Promise<void> {
    await this.#machine(machine).act('resume', { taskId });
  }

  /** Has the machine offer one of its tasks to `to` (this one), which then takes it (handoff-take.ts). */
  async offer({ machine, taskId, to }: { machine: string; taskId: string; to: string }): Promise<Offer> {
    return this.#machine(machine).act('offer', { taskId, to });
  }

  dispose(): void {
    for (const m of this.#machines.values()) m.close();
    this.#machines.clear();
  }
}
