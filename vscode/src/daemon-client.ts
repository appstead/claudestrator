// A window's end of the background engine (`claudestrator.background`): it finds the engine of its workspace folder, or
// starts one, hands it the tasks this window starts, resumes or answers, and hears what needs you there. An engine of
// another build is asked to drain: it finishes its own tasks, and this build's engine takes the new ones.
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

import { daemonPaths, otherEngines, readInfo, readToken } from '../../core/src/daemon/discovery';
import type { EngineHost } from '../../core/src/daemon/discovery';
import { DAEMON_PROTOCOL, frame, lineReader, parseFromDaemon } from '../../core/src/daemon/protocol';
import type { TaskLauncher } from '../../core/src/engine';
import type { DaemonCalls, DaemonClientKind, DaemonMethod, FromDaemon, HostSettings, Secrets } from '../../core/src/daemon/protocol';

/** How long a started engine gets to say it is up. */
const START_MS = 10_000;
/** How long the engine gets to welcome a hello, and to answer a call. */
const ANSWER_MS = 30_000;
/** Reconnecting after the engine went away: from this long, doubling, up to the cap. */
const RETRY_MS = 1000;
const RETRY_MAX_MS = 30_000;

interface ClientArgs {
  /** The workspace folder; its real path names the engine. */
  root: string;
  home: string;
  /** This build's version: its engine's folder, and the one older engines drain for. */
  version: string;
  /** The engine's entry (`dist/vscode/daemon/main.js`), and the folder it treats as the extension's. */
  main: string;
  extensionDir: string;
  /** Whose engine: this host's (an engine of the other host on the folder is left alone). */
  host: EngineHost;
  /** What the engine gets of this window: its settings and secrets, read now. Null for a client that only asks (the command line). */
  snapshot: (() => Promise<{ settings: HostSettings; secrets: Secrets }>) | null;
  /** A push of the engine's (a question, a checkpoint, a finished task, a log line). */
  onPush: (msg: FromDaemon) => void;
  /** The engine's process once connected; null once the connection is gone. */
  onPid: (pid: number | null) => void;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** A task the engine cannot take: it runs in this window. */
  fallback: (taskId: string) => void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout | undefined;
}

interface Conn {
  socket: net.Socket;
  pid: number;
  pending: Map<number, Pending>;
}

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** Connects, says hello with the token, and waits for the welcome. */
function hello(socket: string, token: string, msg: { host?: { settings: HostSettings; secrets: Secrets }; client: DaemonClientKind }, onLine: (msg: FromDaemon) => void): Promise<{ s: net.Socket; pid: number; protocol: number }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(socket);
    let welcomed = false;
    const timer = setTimeout(() => {
      s.destroy();
      reject(fail('no_answer', 'the background engine did not answer'));
    }, ANSWER_MS);
    s.once('error', (e) => {
      clearTimeout(timer);
      if (!welcomed) reject(fail('unreachable', `the background engine cannot be reached: ${e.message}`));
    });
    s.once('close', () => {
      clearTimeout(timer);
      if (!welcomed) reject(fail('refused', 'the background engine closed the connection (its token changed?)'));
    });
    s.on(
      'data',
      lineReader(
        (line) => {
          const r = parseFromDaemon(line);
          if (!r.ok) return;
          if (!welcomed && r.msg.type === 'welcome') {
            welcomed = true;
            clearTimeout(timer);
            resolve({ s, pid: r.msg.pid, protocol: r.msg.protocol });
            return;
          }
          onLine(r.msg);
        },
        () => s.destroy()
      )
    );
    s.write(frame({ type: 'hello', token, protocol: DAEMON_PROTOCOL, ...msg }));
  });
}

export class DaemonClient implements TaskLauncher {
  readonly #args: ClientArgs;
  #conn: Promise<Conn> | null = null;
  #nextId = 1;
  #retry: NodeJS.Timeout | null = null;
  #retryMs = RETRY_MS;
  #drained = false;
  #disposed = false;

  constructor(args: ClientArgs) {
    this.#args = args;
  }

  /** Hands the task to the engine (started if none runs); one it cannot take runs in this window. */
  launch(taskId: string): void {
    this.call('launch', { taskId }).catch((e: Error) => {
      this.#args.log('warn', `${taskId} runs in this window: ${e.message}`);
      this.#args.fallback(taskId);
    });
  }

  /** Connects to the engine that runs now, without starting one, and keeps trying while it is not there: its questions reach this window. */
  watch(): void {
    void this.#connect(false).catch(() => this.#later());
  }

  /** Calls the engine (started if none runs); `timeoutMs` null waits for its answer as long as it takes (a wait). */
  async call<M extends DaemonMethod>(method: M, params: DaemonCalls[M]['params'], { timeoutMs = ANSWER_MS }: { timeoutMs?: number | null } = {}): Promise<DaemonCalls[M]['value']> {
    const conn = await this.#connect(true);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              conn.pending.delete(id);
              reject(fail('no_answer', `the background engine did not answer ${method}`));
            }, timeoutMs);
      conn.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      conn.socket.write(frame({ type: 'req', id, method, params } as never));
    });
  }

  /** The window's settings or secrets changed: the engine gets them, if it runs. */
  pushSettings(): void {
    const snapshot = this.#args.snapshot;
    if (!this.#conn || !snapshot) return;
    void snapshot()
      .then((snap) => this.call('settings', snap))
      .catch((e: Error) => this.#args.log('warn', `the background engine did not get the new settings: ${e.message}`));
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#retry) clearTimeout(this.#retry);
    void this.#conn?.then((c) => c.socket.destroy(), () => undefined);
    this.#conn = null;
  }

  #later(): void {
    if (this.#disposed || this.#retry) return;
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.watch();
    }, this.#retryMs);
    this.#retry.unref();
    this.#retryMs = Math.min(this.#retryMs * 2, RETRY_MAX_MS);
  }

  #connect(start: boolean): Promise<Conn> {
    if (this.#disposed) return Promise.reject(fail('disposed', 'this window no longer uses the background engine'));
    if (this.#conn) return this.#conn;
    const run = this.#open(start);
    this.#conn = run;
    run.catch(() => {
      if (this.#conn === run) this.#conn = null;
    });
    return run;
  }

  async #open(start: boolean): Promise<Conn> {
    const a = this.#args;
    const real = await fs.promises.realpath(a.root);
    const paths = daemonPaths({ home: a.home, workspace: real, host: a.host, version: a.version });
    let info = await readInfo(paths);
    if (!info && !start) throw fail('not_running', 'no background engine runs');
    if (!info) {
      await this.#drainOthers(real);
      this.#spawn(real);
      const until = Date.now() + START_MS;
      while (!info && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 100));
        info = await readInfo(paths);
      }
      if (!info) throw fail('not_started', `the background engine did not start in ${START_MS / 1000}s; its log: ${paths.log}`);
    }
    const token = await readToken(paths);
    if (!token) throw fail('no_token', 'the background engine has no token');
    const pending = new Map<number, Pending>();
    const host = a.snapshot ? await a.snapshot() : null;
    const { s, pid } = await hello(info.socket, token, { ...(host && { host }), client: a.snapshot ? a.host : 'cli' }, (msg) => {
      if (msg.type !== 'res') return a.onPush(msg);
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.value);
      else p.reject(fail(msg.error.code, msg.error.message));
    });
    s.on('error', () => undefined);
    s.on('close', () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(fail('closed', 'the background engine went away'));
      }
      pending.clear();
      this.#conn = null;
      a.onPid(null);
      this.#later();
    });
    this.#retryMs = RETRY_MS;
    a.onPid(pid);
    return { socket: s, pid, pending };
  }

  #spawn(real: string): void {
    const a = this.#args;
    a.log('info', `starting the background engine for ${real}`);
    // In VS Code this is Electron's binary, which runs as plain Node with ELECTRON_RUN_AS_NODE.
    const child = spawn(process.execPath, [a.main, '--workspace', real, '--host', a.host, '--version', a.version, '--extension-dir', a.extensionDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: path.dirname(a.main),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.on('error', (e) => a.log('error', `the background engine did not start: ${e.message}`));
    child.unref();
  }

  /** Engines of other builds on this folder take no new task: they finish theirs, and exit. */
  async #drainOthers(real: string): Promise<void> {
    if (this.#drained) return;
    this.#drained = true;
    const a = this.#args;
    for (const dir of await otherEngines({ home: a.home, workspace: real, host: a.host, version: a.version })) {
      const files = { info: path.join(dir, 'engine.json'), token: path.join(dir, 'engine.token') };
      const [info, token] = await Promise.all([readInfo(files), readToken(files)]);
      if (!info || !token) continue;
      try {
        const { s } = await hello(info.socket, token, { client: a.host }, () => undefined);
        s.write(frame({ type: 'req', id: 1, method: 'drain', params: {} }));
        s.end();
        a.log('info', `the background engine of build ${info.version} (process ${info.pid}) drains: it finishes its tasks, and this build's takes new ones`);
      } catch (e) {
        a.log('warn', `the background engine of build ${info.version} was not asked to drain: ${(e as Error).message}`);
      }
    }
  }
}
