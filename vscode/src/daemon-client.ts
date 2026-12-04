// A window's end of the background engine (`claudestrator.background`): it finds the engine of its workspace folder, or
// starts one, hands it the tasks this window starts, resumes or answers, and hears what needs you there. An engine of
// another build is asked to drain: it finishes its own tasks, and this build's engine takes the new ones.
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { daemonPaths, otherEngines, readInfo, readToken } from '../../core/src/daemon/discovery';
import type { EngineHost } from '../../core/src/daemon/discovery';
import { openConnection, type Connection } from '../../core/src/daemon/client';
import type { TaskLauncher } from '../../core/src/engine';
import type { DaemonCalls, DaemonClientKind, DaemonMethod, FromDaemon, HostSettings, Secrets } from '../../core/src/daemon/protocol';

/** How long a started engine gets to say it is up. */
const START_MS = 10_000;
/** Reconnecting after the engine went away: from this long, doubling, up to the cap. */
const RETRY_MS = 1000;
const RETRY_MAX_MS = 30_000;

interface ClientArgs {
  /** The workspace folder; its real path names the engine. */
  root: string;
  home: string;
  /** This build's version: its engine's folder, and the one older engines drain for. */
  version: string;
  /** The engine's entry (`dist/vscode/daemon/main.js`), and the folder it treats as the extension's. Null where the engine is an app that runs or not (the desktop app): none is started. */
  main: string | null;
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

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

interface CallArgs<M extends DaemonMethod> {
  method: M;
  params: DaemonCalls[M]['params'];
  opts?: { timeoutMs?: number | null } | undefined;
}

export class DaemonClient implements TaskLauncher {
  readonly #args: ClientArgs;
  #conn: Promise<Connection> | null = null;
  #retry: NodeJS.Timeout | null = null;
  #retryMs = RETRY_MS;
  #drained = false;
  #disposed = false;

  constructor(args: ClientArgs) {
    this.#args = args;
  }

  /** Hands the task to the engine (started if none runs); one it cannot take runs in this window. */
  launch(taskId: string): void {
    this.call({ method: 'launch', params: { taskId } }).catch((e: Error) => {
      this.#args.log('warn', `${taskId} runs in this window: ${e.message}`);
      this.#args.fallback(taskId);
    });
  }

  /** Connects to the engine that runs now, without starting one, and keeps trying while it is not there: its questions reach this window. */
  watch(): void {
    void this.#connect(false).catch(() => this.#later());
  }

  /** Calls the engine (started if none runs); `timeoutMs` null waits for its answer as long as it takes (a wait). */
  async call<M extends DaemonMethod>({ method, params, opts = {} }: CallArgs<M>): Promise<DaemonCalls[M]['value']> {
    return (await this.#connect(true)).call(method, params, opts);
  }

  /** The window's settings or secrets changed: the engine gets them, if it runs. */
  pushSettings(): void {
    const snapshot = this.#args.snapshot;
    if (!this.#conn || !snapshot) return;
    void snapshot()
      .then((snap) => this.call({ method: 'settings', params: snap }))
      .catch((e: Error) => this.#args.log('warn', `the background engine did not get the new settings: ${e.message}`));
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#retry) clearTimeout(this.#retry);
    void this.#conn?.then((c) => c.close(), () => undefined);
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

  #connect(start: boolean): Promise<Connection> {
    if (this.#disposed) return Promise.reject(fail('disposed', 'this window no longer uses the background engine'));
    if (this.#conn) return this.#conn;
    const run = this.#open(start);
    this.#conn = run;
    run.catch(() => {
      if (this.#conn === run) this.#conn = null;
    });
    return run;
  }

  async #open(start: boolean): Promise<Connection> {
    const a = this.#args;
    const real = await fs.promises.realpath(a.root);
    const paths = daemonPaths({ home: a.home, workspace: real, host: a.host, version: a.version });
    let info = await readInfo(paths);
    if (!info) {
      if (!start) throw fail('not_running', 'no background engine runs');
      if (!a.main) throw fail('not_running', `Claudestrator (the desktop app) is not open on ${real}: open it, then try again`);
      await this.#drainOthers(real);
      this.#spawn(real, a.main);
      const until = Date.now() + START_MS;
      while (!info && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 100));
        info = await readInfo(paths);
      }
      if (!info) throw fail('not_started', `the background engine did not start in ${START_MS / 1000}s; its log: ${paths.log}`);
    }
    const token = await readToken(paths);
    if (!token) throw fail('no_token', 'the background engine has no token');
    const host = a.snapshot ? await a.snapshot() : undefined;
    // A client replaced by another (the settings changed) says nothing more: what it would clear is the new one's.
    const conn = await openConnection({ socket: info.socket, token, client: this.#kind(), host, onPush: (msg) => void (this.#disposed || a.onPush(msg)) });
    if (this.#disposed) {
      // Opened after the window let it go: closed at once, not left to the engine.
      conn.close();
      throw fail('disposed', 'this window no longer uses the background engine');
    }
    conn.onClose(() => {
      if (this.#disposed) return;
      this.#conn = null;
      a.onPid(null);
      this.#later();
    });
    this.#retryMs = RETRY_MS;
    a.onPid(conn.pid);
    return conn;
  }

  /** What it says it is: a window of its host, or a client that only asks. */
  #kind(): DaemonClientKind {
    const host = this.#args.host;
    return this.#args.snapshot && host !== 'desktop' ? host : 'cli';
  }

  #spawn(real: string, main: string): void {
    const a = this.#args;
    a.log('info', `starting the background engine for ${real}`);
    // In VS Code this is Electron's binary, which runs as plain Node with ELECTRON_RUN_AS_NODE.
    const child = spawn(process.execPath, [main, '--workspace', real, '--host', a.host, '--version', a.version, '--extension-dir', a.extensionDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: path.dirname(main),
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
        const conn = await openConnection({ socket: info.socket, token, client: this.#kind() });
        await conn.call('drain', {}).finally(() => conn.close());
        a.log('info', `the background engine of build ${info.version} (process ${info.pid}) drains: it finishes its tasks, and this build's takes new ones`);
      } catch (e) {
        a.log('warn', `the background engine of build ${info.version} was not asked to drain: ${(e as Error).message}`);
      }
    }
  }
}
