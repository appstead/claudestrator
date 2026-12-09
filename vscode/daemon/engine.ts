// The background engine: the extension's Orchestrator, on the shim, with no window. Windows hand it the tasks they start,
// resume or answer; it runs them as a window would (agents, checks, services, the guard), and tells the windows that
// are connected what needs you, or, with none, the operating system.
import * as fs from 'fs';
import * as path from 'path';

import * as shim from '../../core/src/vscode-shim';
import { writeAtomic } from '../../core/src/files';
import { checkpointTitle } from '../../core/src/describe';
import { botTokenFrom } from '../../core/src/remote/telegram';
import { engineCalls, pushOf, runningIn } from './calls';
import { Orchestrator } from '../src/orchestrator';
import type { DaemonPaths, EngineHost } from '../../core/src/daemon/discovery';
import type { FromDaemon, Hello, HostSettings, Secrets } from '../../core/src/daemon/protocol';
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
  /** The settings' last write: the next one waits for it. */
  #kept: Promise<void> = Promise.resolve();
  draining = false;
  /** What it answers its clients (calls.ts). */
  readonly call: ReturnType<typeof engineCalls>;

  constructor(args: BackgroundArgs) {
    this.#args = args;
    this.call = engineCalls({
      orchestrator: () => this.#orchestrator(),
      started: () => this.#started,
      version: args.version,
      clients: () => this.#args.clients(),
      draining: () => this.draining,
      drain: () => {
        this.draining = true;
        this.#args.log('info', 'draining: a newer engine takes new tasks; this one exits once its own are through');
        setImmediate(this.#args.changed);
      },
      settings: async (settings, secrets) => {
        this.#apply(settings, secrets);
        if (this.#started) await this.#started.reloadSecrets();
      },
    });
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
    return runningIn(this.#started);
  }

  /** A machine's own bot token (TELEGRAM_BOT_TOKEN) starts the orchestrator at once: the bot lives in it, and with no window nothing else would start it. */
  startOwnBot(env: NodeJS.ProcessEnv): void {
    if (botTokenFrom({ stored: undefined, env })) void this.#orchestrator();
  }

  /**
   * Whether its Telegram bot polls, or is about to. One that gave way to another process tries no more: the engine may
   * exit then, and the next start tries again.
   */
  botRuns(): boolean {
    const state = this.#started?.telegram.remote?.state;
    return state === 'starting' || state === 'polling';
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

  /** Stops what runs (its tasks resume from the same step), its bot and the phone's tunnel, and lets go of the rest. */
  async stop(): Promise<void> {
    const orch = this.#started;
    if (!orch) return;
    // The tunnel's ssh outlives a process that only disposes of it, and holds the server's port from the next engine.
    await orch.shutdown('the background engine stopped');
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
    // Kept for a start with no window: the settings only, never a secret. Whole or not at all, one write after the
    // other: two windows' settings at once must not leave half of each, nor the older last.
    const text = JSON.stringify(settings);
    this.#kept = this.#kept
      .then(() => writeAtomic(this.#args.paths.settings, text, { mode: 0o600 }))
      .catch((e: Error) => this.#args.log('warn', `the settings were not kept: ${e.message}`));
  }

  #orchestrator(): Promise<Orchestrator> {
    if (this.#orch) return this.#orch;
    const { paths, extensionDir, version, host } = this.#args;
    let made: Orchestrator | null = null;
    const run = shim.createContext({ storageDir: path.join(paths.dir, 'storage'), extensionDir, version, host }).then(async (context) => {
      const orch = (made = new Orchestrator(toVscodeContext(context)));
      orch.onEngine((e) => this.#onEngine(e));
      orch.onDidChange(() => this.#args.changed());
      if (!this.#heard) await this.#loadCached();
      await orch.init();
      this.#started = orch;
      this.#args.log('info', `the engine runs for ${this.#args.workspace}`);
      return orch;
    });
    this.#orch = run;
    run.catch((e: Error) => {
      this.#args.log('error', `the engine did not start: ${e.stack || e.message}`);
      // Set up again on the next call: a failure (a config being written, a folder not there yet) is not for good,
      // and what this one opened (its hook server, its settings listener) goes.
      if (this.#orch === run) this.#orch = null;
      made?.dispose();
    });
    return run;
  }

  #onEngine(e: EngineEvent): void {
    const { push, clients, notify, log } = this.#args;
    const msg = pushOf(e);
    if (msg) push(msg);
    if (msg && msg.type === 'log') log(msg.level, msg.message, msg.taskId);
    // With no window connected, the operating system says what needs you.
    if (clients() > 0) return;
    if (e.name === 'permission') notify(`${e.data.taskId} asks you`, `${e.data.agent} asks to use ${e.data.tool}. Open Claudestrator to answer, or it is denied in 14 minutes.`);
    else if (e.name === 'checkpoint') notify(`${e.data.taskId} needs you`, `${checkpointTitle(e.data.checkpoint)}: ${e.data.title}`);
    else if (e.name === 'finished') notify(`${e.data.taskId} is done`, e.data.state.spec ? e.data.state.spec.title : '');
  }
}
