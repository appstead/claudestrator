// The background engine: the extension's Orchestrator, on the shim, with no window. Windows hand it the tasks they start,
// resume or answer; it runs them as a window would (agents, checks, services, the guard), and tells the windows that
// are connected what needs you, or, with none, the operating system.
import * as fs from 'fs';
import * as path from 'path';

import * as shim from '../../core/src/vscode-shim';
import { checkpointTitle } from '../../core/src/describe';
import { engineOps } from '../../core/src/bridge';
import { DAEMON_PROTOCOL } from '../../core/src/daemon/protocol';
import { Orchestrator } from '../src/orchestrator';
import type { DaemonPaths, EngineHost } from '../../core/src/daemon/discovery';
import type { DaemonCalls, DaemonMethod, FromDaemon, Hello, HostSettings, Secrets } from '../../core/src/daemon/protocol';
import type { EngineEvent } from '../../core/src/wire';
import type { DaemonTarget } from './server';
import type { LogLevel } from './log';

/** Settings that are the window's own, not the engine's: its folder is the one it was started for, and it runs its tasks itself. */
const WINDOW_ONLY = ['claudestrator.workspaceFolder', 'claudestrator.background'];

interface BackgroundArgs {
  workspace: string;
  paths: DaemonPaths;
  host: EngineHost;
  version: string;
  extensionDir: string;
  log: (level: LogLevel, message: string, taskId?: string) => void;
  /** A notification of the operating system's, while no window is connected. */
  notify: (title: string, body: string) => void;
  /** Pushes to the connected windows, and how many there are. */
  push: (msg: FromDaemon) => void;
  clients: () => number;
  /** What it runs, or whether it drains, may have changed: time to look whether to exit. */
  changed: () => void;
}

const toVscodeContext = (c: shim.ExtensionContext): ConstructorParameters<typeof Orchestrator>[0] => c as unknown as ConstructorParameters<typeof Orchestrator>[0];

export class BackgroundEngine implements DaemonTarget {
  readonly #args: BackgroundArgs;
  #settings: HostSettings = {};
  #secrets: Secrets = {};
  #orch: Promise<Orchestrator> | null = null;
  #started: Orchestrator | null = null;
  /** A window has said hello with its settings. */
  #heard = false;
  draining = false;

  constructor(args: BackgroundArgs) {
    this.#args = args;
    shim.setWorkspaceFolders([args.workspace]);
    shim.setHost({
      request: async <T>(method: string, params: unknown): Promise<T> => {
        const p = (params ?? {}) as { op?: unknown; key?: unknown; message?: unknown };
        if (method === 'secret' && p.op === 'get' && typeof p.key === 'string') return this.#secrets[p.key] as T;
        // A question a window would show: there is none, so nothing is chosen, and the log says what it was.
        if (method === 'showMessage') {
          args.log('info', `(no window to show it) ${String(p.message)}`);
          return undefined as T;
        }
        throw Object.assign(new Error(`the background engine has no window to ${method} in`), { code: 'no_window' });
      },
      post: () => undefined,
      revealDashboard: () => undefined,
    });
  }

  /** The tasks it runs now. */
  running(): string[] {
    return this.#started ? this.#started.engines().flatMap((e) => [...e.running]) : [];
  }

  /** The settings it last had from a window, for an engine no window has said hello to (one the command line started). */
  async #loadCached(): Promise<void> {
    const text = await fs.promises.readFile(this.#args.paths.settings, 'utf8').catch(() => null);
    let cached: unknown = null;
    try {
      cached = text === null ? null : JSON.parse(text);
    } catch {
      // a broken cache: the defaults
    }
    if (typeof cached === 'object' && cached !== null && !Array.isArray(cached) && !this.#heard) this.#apply(cached as HostSettings, this.#secrets);
  }

  hello(h: Hello): void {
    // A client that only asks (the CLI, an engine of a newer build that drains this one) changes nothing.
    if (!h.host) return;
    this.#heard = true;
    this.#apply(h.host.settings, h.host.secrets);
    void this.#orchestrator();
  }

  async call<M extends DaemonMethod>(method: M, params: DaemonCalls[M]['params']): Promise<DaemonCalls[M]['value']> {
    return (await this.#call(method, params as never)) as DaemonCalls[M]['value'];
  }

  async #call(method: DaemonMethod, params: DaemonCalls[DaemonMethod]['params']): Promise<unknown> {
    switch (method) {
      case 'launch': {
        const { taskId } = params as DaemonCalls['launch']['params'];
        if (this.draining) throw Object.assign(new Error('this engine is draining: a newer one takes new tasks'), { code: 'draining' });
        const orch = await this.#orchestrator();
        await orch.ensureReady();
        orch.engine!.runHere(taskId);
        return null;
      }
      case 'message': {
        const { taskId, text } = params as DaemonCalls['message']['params'];
        const orch = await this.#orchestrator();
        (orch.engineOf(taskId) ?? orch.engine!).sendMessage(taskId, text);
        return null;
      }
      case 'permissions':
        return this.#started ? this.#started.pendingPermissions() : [];
      case 'permissionReply': {
        const { requestId, allow, message } = params as DaemonCalls['permissionReply']['params'];
        return this.#started ? this.#started.permissionReply(requestId, allow, message) : false;
      }
      case 'awake': {
        const { taskId, minutes } = params as DaemonCalls['awake']['params'];
        const orch = await this.#orchestrator();
        await orch.ensureReady();
        if (minutes === 0) orch.keepAwake.drop(taskId);
        else orch.keepAwake.want(taskId, minutes);
        return null;
      }
      case 'settings': {
        const { settings, secrets } = params as DaemonCalls['settings']['params'];
        this.#apply(settings, secrets);
        if (this.#started) await this.#started.reloadSecrets();
        return null;
      }
      case 'status':
        return { pid: process.pid, version: this.#args.version, protocol: DAEMON_PROTOCOL, running: this.running(), clients: this.#args.clients(), draining: this.draining };
      case 'drain':
        this.draining = true;
        this.#args.log('info', 'draining: a newer engine takes new tasks; this one exits once its own are through');
        setImmediate(this.#args.changed);
        return null;
      // The bridge's operations, as the MCP bridge of a window does them: over this engine.
      case 'scenarios':
        return (await this.#ops()).scenarios();
      case 'tasks':
        return (await this.#ops()).tasks();
      case 'task':
        return (await this.#ops()).task((params as DaemonCalls['task']['params']).taskId);
      case 'start': {
        if (this.draining) throw Object.assign(new Error('this engine is draining: a newer one takes new tasks'), { code: 'draining' });
        return (await this.#ops(true)).start(params as DaemonCalls['start']['params']);
      }
      case 'answer':
        await (await this.#ops(true)).answer(params as DaemonCalls['answer']['params']);
        return null;
      case 'stop':
        await (await this.#ops()).stop((params as DaemonCalls['stop']['params']).taskId);
        return null;
      case 'resume':
        await (await this.#ops(true)).resume((params as DaemonCalls['resume']['params']).taskId);
        return null;
      case 'wait':
        return (await this.#ops()).wait(params as DaemonCalls['wait']['params']);
      default: {
        const unknown: never = method;
        throw new Error(`unknown method ${String(unknown)}`);
      }
    }
  }

  /** The bridge's operations over this engine; `ready`: after the health checks, for what runs an agent. */
  async #ops(ready = false): Promise<ReturnType<typeof engineOps>> {
    const orch = await this.#orchestrator();
    if (ready) await orch.ensureReady();
    return engineOps(() => orch.engine);
  }

  /** Stops what runs (its tasks resume from the same step) and lets go of the rest. */
  async stop(): Promise<void> {
    const orch = this.#started;
    if (!orch) return;
    await orch.stopAll();
    orch.dispose();
  }

  #apply(next: HostSettings, secrets: Secrets): void {
    const settings: HostSettings = { ...next };
    for (const key of WINDOW_ONLY) delete settings[key];
    const keys = new Set([...Object.keys(settings), ...Object.keys(this.#settings)]);
    const changed = [...keys].filter((k) => JSON.stringify(settings[k]) !== JSON.stringify(this.#settings[k]));
    this.#settings = settings;
    this.#secrets = { ...secrets };
    shim.setSettings(settings, changed);
    // Kept for a start with no window: the settings only, never a secret.
    void fs.promises
      .writeFile(this.#args.paths.settings, JSON.stringify(settings), { mode: 0o600 })
      .catch((e: Error) => this.#args.log('warn', `the settings were not kept: ${e.message}`));
  }

  #orchestrator(): Promise<Orchestrator> {
    if (this.#orch) return this.#orch;
    const { paths, extensionDir, version, host } = this.#args;
    const context = shim.createContext({ storageDir: path.join(paths.dir, 'storage'), extensionDir, version, host });
    const orch = new Orchestrator(toVscodeContext(context));
    orch.onEngine((e) => this.#onEngine(e));
    orch.onDidChange(() => this.#args.changed());
    this.#orch = (this.#heard ? Promise.resolve() : this.#loadCached()).then(() => orch.init()).then(() => {
      this.#started = orch;
      this.#args.log('info', `the engine runs for ${this.#args.workspace}`);
      return orch;
    });
    this.#orch.catch((e: Error) => this.#args.log('error', `the engine did not start: ${e.stack || e.message}`));
    return this.#orch;
  }

  #onEngine(e: EngineEvent): void {
    const { push, clients, notify, log } = this.#args;
    const alone = clients() === 0;
    switch (e.name) {
      case 'permission':
        push({ type: 'permission', request: e.data });
        if (alone) notify(`${e.data.taskId} asks you`, `${e.data.agent} asks to use ${e.data.tool}. Open Claudestrator to answer, or it is denied in 14 minutes.`);
        return;
      case 'permissionDone':
        return push({ type: 'permissionDone', requestId: e.data });
      case 'checkpoint':
        push({ type: 'checkpoint', taskId: e.data.taskId });
        if (alone) notify(`${e.data.taskId} needs you`, `${checkpointTitle(e.data.checkpoint)}: ${e.data.title}`);
        return;
      case 'finished':
        push({ type: 'finished', taskId: e.data.taskId });
        if (alone) notify(`${e.data.taskId} is done`, e.data.state.spec ? e.data.state.spec.title : '');
        return;
      case 'log': {
        const level = e.data.level === 'error' || e.data.level === 'warn' ? e.data.level : 'info';
        log(level, e.data.message, e.data.taskId);
        push({ type: 'log', level, message: e.data.message, ...(e.data.taskId && { taskId: e.data.taskId }) });
        return;
      }
      default:
      // What an agent does now, and its output, the windows read from the task's files.
    }
  }
}
