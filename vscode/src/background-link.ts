// The background engine this window hands its tasks to (`claudestrator.background`): the connection, what it is told of
// the window (settings and secrets), and the questions its agents wait on, listed and answered here.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Engine } from '../../core/src/engine';
import { daemonPaths, readInfo, type EngineHost } from '../../core/src/daemon/discovery';
import type { FromDaemon, HostSettings, Secrets } from '../../core/src/daemon/protocol';
import type { AgentMessage, EngineEvent, PermissionRequest } from '../../core/src/wire';
import { DaemonClient } from './daemon-client';
import type { LauncherArgs } from './cli-install';
import { CREDENTIAL_KEYS } from './credentials';
import { TELEGRAM_SECRET_KEY } from './telegram-host';
import { settings } from './settings';

/** How long the background engine gets to confirm it has an answer to an agent's question. */
const PERMISSION_REPLY_MS = 10_000;

/** Settings the engine reads besides its own: the account the agents use (ctx-man and the Claude Code extension). */
const ENGINE_SETTINGS = (platform: NodeJS.Platform): string[] => [`terminal.integrated.env.${platform === 'darwin' ? 'osx' : platform === 'win32' ? 'windows' : 'linux'}`, 'claudeCode.environmentVariables'];

/** The extension's own settings, as its package.json declares them. */
function ownSettingKeys(packageJSON: unknown): string[] {
  const contributes = typeof packageJSON === 'object' && packageJSON !== null ? (packageJSON as { contributes?: { configuration?: { properties?: unknown } } }).contributes : undefined;
  const properties = contributes && contributes.configuration ? contributes.configuration.properties : undefined;
  return typeof properties === 'object' && properties !== null ? Object.keys(properties) : [];
}

interface ReplyArgs {
  requestId: string;
  allow: boolean;
  message?: string | undefined;
}

interface BackgroundLinkArgs {
  context: Pick<vscode.ExtensionContext, 'extension' | 'extensionPath' | 'secrets'>;
  root: () => string | null;
  changed: () => void;
  emit: (e: EngineEvent) => void;
}

class BackgroundLink {
  /** The connection to the background engine, while the setting is on and the engine is this build's. */
  client: DaemonClient | null = null;
  readonly #args: BackgroundLinkArgs;
  /** The questions the background engine's agents wait on. */
  readonly #questions = new Map<string, PermissionRequest>();

  constructor(args: BackgroundLinkArgs) {
    this.#args = args;
  }

  #log(level: 'info' | 'warn' | 'error', message: string, taskId?: string): void {
    this.#args.emit({ name: 'log', data: { level, message: `[background] ${message}`, ...(taskId && { taskId }) } });
  }

  /**
   * With `claudestrator.background` on, the engine hands the tasks it starts, resumes or answers to the background
   * engine of its folder (one it cannot reach: they run here); off, they run in this window.
   */
  attach(engine: Engine | null): void {
    this.client?.dispose();
    this.client = null;
    this.forgetQuestions();
    const root = this.#args.root();
    if (!engine || !root) return;
    engine.backgroundPid = null;
    // The desktop app is its own background: it starts no other engine.
    const host = settings().get('background') === true ? this.host() : null;
    if (!host || host === 'desktop') {
      engine.launcher = { launch: (taskId) => engine.runHere(taskId) };
      return;
    }
    const { context } = this.#args;
    const client = new DaemonClient({
      root,
      home: os.homedir(),
      version: context.extension.packageJSON.version,
      main: this.daemonMain(),
      extensionDir: context.extensionPath,
      host,
      snapshot: () => this.snapshot(),
      onPush: (msg) => this.onPush(engine, msg),
      onPid: (pid) => {
        engine.backgroundPid = pid;
        if (pid === null) this.forgetQuestions();
        // Questions its agents asked before this window connected.
        else
          void client.call({ method: 'permissions', params: {} }).then(
            (list) => {
              for (const p of list) this.#questions.set(p.requestId, p);
              this.#args.changed();
            },
            () => undefined
          );
        this.#args.changed();
      },
      log: (level, message) => this.#log(level, message),
      fallback: (taskId) => engine.runHere(taskId),
    });
    engine.launcher = client;
    this.client = client;
    client.watch();
  }

  /** Stops this build's background engine of the folder (SIGTERM: its tasks stop, and resume from the same step); what happened, in a line. */
  async stop(): Promise<string> {
    const host = this.host();
    const root = this.#args.root();
    if (!root || !host) return 'Open a folder first.';
    const real = await fs.promises.realpath(root);
    const info = await readInfo(daemonPaths({ home: os.homedir(), workspace: real, host, version: this.#args.context.extension.packageJSON.version }));
    if (!info) return 'No background engine runs for this folder.';
    process.kill(info.pid, 'SIGTERM');
    return `The background engine (process ${info.pid}) stops. Its tasks resume from the same step when you resume them${settings().get('background') === true ? '; the next task you start starts it again' : ''}.`;
  }

  /** Whose engine this is: VS Code's, a JetBrains IDE's (the extension's code in its sidecar), or the desktop app's. */
  host(): EngineHost | null {
    const name: unknown = this.#args.context.extension.packageJSON.name;
    return name === 'claudestrator' ? 'vscode' : name === 'claudestrator-jetbrains' ? 'jetbrains' : name === 'claudestrator-desktop' ? 'desktop' : null;
  }

  /** The `claudestrator` launcher of this build: this host's Node and its command line; none where there is no background engine. */
  cliLauncher(): LauncherArgs | null {
    const host = this.host();
    if (!host) return null;
    const { context } = this.#args;
    return {
      home: os.homedir(),
      platform: process.platform,
      localAppData: process.env.LOCALAPPDATA,
      node: process.execPath,
      script: path.join(context.extensionPath, 'dist', 'vscode', 'daemon', 'cli.js'),
      host,
      version: context.extension.packageJSON.version,
      // The desktop app has one Claudestrator directory: the command line's when it finds none from where it runs.
      workspace: host === 'desktop' ? this.#args.root() : null,
    };
  }

  /** The background engine's entry, in this build. */
  daemonMain(): string {
    return path.join(this.#args.context.extensionPath, 'dist', 'vscode', 'daemon', 'main.js');
  }

  /** What the background engine gets of this window: the settings it reads and the secrets, as they are now. */
  async snapshot(): Promise<{ settings: HostSettings; secrets: Secrets }> {
    const all = vscode.workspace.getConfiguration();
    const settings: HostSettings = {};
    for (const key of [...ownSettingKeys(this.#args.context.extension.packageJSON), ...ENGINE_SETTINGS(process.platform)]) {
      const value = all.get(key);
      if (value !== undefined) settings[key] = value;
    }
    const secrets: Secrets = {};
    for (const key of [...CREDENTIAL_KEYS, TELEGRAM_SECRET_KEY]) {
      const value = await this.#args.context.secrets.get(key);
      if (value) secrets[key] = value;
    }
    return { settings, secrets };
  }

  /** The settings or secrets changed: the background engine runs with them as they are now. */
  pushSettings(): void {
    this.client?.pushSettings();
  }

  /** A changed setting the background engine reads. */
  settingChanged(e: vscode.ConfigurationChangeEvent): void {
    if (this.client && ['claudestrator', ...ENGINE_SETTINGS(process.platform)].some((k) => e.affectsConfiguration(k))) this.client.pushSettings();
  }

  /** What the background engine says: its agents' questions, its tasks that need you or are done, its log. */
  onPush(engine: Engine, msg: FromDaemon): void {
    const { emit, changed } = this.#args;
    switch (msg.type) {
      case 'permission':
        this.#questions.set(msg.request.requestId, msg.request);
        emit({ name: 'permission', data: msg.request });
        return changed();
      case 'permissionDone':
        if (this.#questions.delete(msg.requestId)) emit({ name: 'permissionDone', data: msg.requestId });
        return changed();
      case 'checkpoint':
      case 'finished':
        void engine.svc.state(msg.taskId).then(
          (state) => {
            if (msg.type === 'finished') emit({ name: 'finished', data: { taskId: msg.taskId, state } });
            else if (state.checkpoint) emit({ name: 'checkpoint', data: { taskId: msg.taskId, checkpoint: state.checkpoint, title: state.spec ? state.spec.title : msg.taskId } });
          },
          () => undefined
        );
        return;
      case 'log':
        return this.#log(msg.level, msg.message, msg.taskId);
      case 'welcome':
      case 'res':
        return;
      default: {
        const unknown: never = msg;
        void unknown;
      }
    }
  }

  /** The background engine went: none of its agents waits on an answer from here. */
  forgetQuestions(): void {
    for (const id of this.#questions.keys()) this.#args.emit({ name: 'permissionDone', data: id });
    this.#questions.clear();
  }

  questions(): PermissionRequest[] {
    return [...this.#questions.values()];
  }

  /**
   * Answers a question of the background engine's agent. True once the engine confirms it has the answer; false when
   * none waits for it any more; an error when the engine cannot be reached or does not answer in time, and the
   * question stays listed for another try.
   */
  async reply({ requestId, allow, message }: ReplyArgs): Promise<boolean> {
    if (!this.client || !this.#questions.has(requestId)) return false;
    let applied: boolean;
    try {
      applied = await this.client.call({ method: 'permissionReply', params: { requestId, allow, ...(message !== undefined && { message }) }, opts: { timeoutMs: PERMISSION_REPLY_MS } });
    } catch (e) {
      const why = (e as Error).message;
      this.#log('warn', `your answer did not reach the engine: ${why}`);
      throw new Error(`Your answer did not reach the background engine: ${why}`);
    }
    // The engine has answered, yes or no: it no longer waits, and its other windows are told so.
    if (this.#questions.delete(requestId)) {
      this.#args.emit({ name: 'permissionDone', data: requestId });
      this.#args.changed();
    }
    return applied;
  }

  /** A message for the agent of a task the background engine runs. */
  async send(taskId: string, message: AgentMessage): Promise<void> {
    await this.client!.call({ method: 'message', params: { taskId, ...message } });
  }

  /** Keeps the computer awake while the task runs there (0 minutes: no longer). */
  awake(taskId: string, minutes: number | null): void {
    this.client?.call({ method: 'awake', params: { taskId, minutes } }).catch((e: Error) => this.#log('warn', `the computer may sleep while ${taskId} runs: ${e.message}`, taskId));
  }

  dispose(): void {
    this.client?.dispose();
  }
}

export { BackgroundLink };
