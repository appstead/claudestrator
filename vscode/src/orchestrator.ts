// The extension's service: one engine per workspace root, the environment it runs in, and change events
// for the tree, the status bar and the dashboard.
import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Engine } from '../../core/src/engine';
import { exists, writeAtomic } from '../../core/src/files';
import { ClaudeRunner, sameWindows } from '../../core/src/runner';
import { HookServer } from '../../core/src/hookserver';
import { SeenTasks } from '../../core/src/seen';
import { TerminalSessions } from './terminals';
import { DaemonClient } from './daemon-client';
import type { Machines } from '../../core/src/machines';
import { daemonPaths, readInfo } from '../../core/src/daemon/discovery';
import type { EngineHost } from '../../core/src/daemon/discovery';
import type { LauncherArgs } from './cli-install';
import { BridgeServer, engineOps } from '../../core/src/bridge';
import { bridgeMcpConfig, terminalAgents, terminalArgs, terminalPrompt } from '../../core/src/terminal';
import { setChildEnv, getChildEnv } from '../../core/src/git';
import { resolveDefaults } from '../../core/src/defaults';
import * as mcp from '../../core/src/mcp';
import { exec } from '../../core/src/git';
import { AtlassianClient } from '../../core/src/intake';
import { BitbucketClient } from '../../core/src/bitbucket';
import { TelegramRemote } from '../../core/src/remote/remote';
import { tunnelKind } from '../../core/src/remote/tunnel';
import { workspaceOf, type WorkspaceProvider } from '../../core/src/remote/hub';
import { TelegramError, botIdOf, httpTelegram, parseMe } from '../../core/src/remote/telegram';
import { PairingFile, newCode, pairedWith } from '../../core/src/remote/pairing';
import type { BotEngine } from '../../core/src/remote/bot';
import * as os from 'os';
import { probe, expand, accountLabel, statuslineSnapshot, claudeAccounts, which } from '../../core/src/env';
import { findAwakeTool, awakeArgs, KeepAwake, type Held } from '../../core/src/awake';
import { spawn } from 'child_process';
import { projectConfigFile, userConfigFile, loadConfig, type ResolveResult } from '../../core/src/config';
import type { Defaults } from '../../core/src/defaults';
import type { Probe, StatuslineSnapshot } from '../../core/src/env';
import * as view from '../../core/src/view';
import type { TaskEntry } from '../../core/src/view';
import type { Diagnostic } from '../../core/src/types';
import type { Account, AccountEntry, AwakeTool, EngineEvent, LimitWindow, StoredLimits, PermissionRequest, ServerTunnel, TelegramCode, TelegramSettings, TunnelChoice } from '../../core/src/wire';
import type { FromDaemon, HostSettings, Secrets } from '../../core/src/daemon/protocol';
import { resolveLayout, type StateLayout } from '../../core/src/state';

/** How long one reading of the tasks serves the task list, the dashboard and the quick pick that refresh together. */
const CARDS_MS = 1000;
/** How long the background engine gets to confirm it has an answer to an agent's question. */
const PERMISSION_REPLY_MS = 10_000;

/** Which account the agents use and why: from settings and the environment, without reading a file. */
type AccountChoice = Pick<Account, 'dir' | 'shownDir' | 'label' | 'source' | 'sourceText'>;

const SECRET_KEY = 'claudestrator.atlassianToken';
/** The accounts' folders you removed (signed out of): left off the lists, though they stay on disk (globalState). */
const HIDDEN_ACCOUNTS = 'claudestrator.hiddenAccounts';
/** The port this window's terminals post their hooks to (workspaceState): listened on again after a reload. */
const TERMINAL_PORT = 'claudestrator.terminalHookPort';
/** Where this window's Claude terminals reach the bridge, and with which token, while one is open: a reload keeps them. */
const BRIDGE_PORT = 'claudestrator.terminalBridgePort';
const BRIDGE_SECRET_KEY = 'claudestrator.terminalBridgeToken';
const BITBUCKET_SECRET_KEY = 'claudestrator.bitbucketToken';
/** The Telegram bot's token, from @BotFather: whoever has it can sign in to the bot's Mini App, so it is a secret. */
const TELEGRAM_SECRET_KEY = 'claudestrator.telegramToken';

/** What the machine check found. After a failed probe only `error` and a failed `claude` are known. */
interface Health {
  error?: string;
  PATH?: string;
  env?: NodeJS.ProcessEnv;
  claude: Partial<Probe['claude']> & { ok: boolean };
  git: Partial<Probe['git']>;
  gh: Partial<Probe['gh']>;
  glab: Partial<Probe['glab']>;
  checkedAt?: string;
}

interface McpState {
  servers: mcp.McpServer[];
  checking: boolean;
  checkedAt: string | null;
  error: string | null;
}

interface McpLogin {
  since: number;
  terminal: vscode.Terminal;
  lines: string[];
}

interface AuthInfo {
  loggedIn: boolean;
  email?: string;
  plan?: string;
}

/** Settings the engine reads besides its own: the account the agents use (ctx-man and the Claude Code extension). */
const ENGINE_SETTINGS = (platform: NodeJS.Platform): string[] => [`terminal.integrated.env.${platform === 'darwin' ? 'osx' : platform === 'win32' ? 'windows' : 'linux'}`, 'claudeCode.environmentVariables'];

/** The extension's own settings, as its package.json declares them. */
function ownSettingKeys(packageJSON: unknown): string[] {
  const contributes = typeof packageJSON === 'object' && packageJSON !== null ? (packageJSON as { contributes?: { configuration?: { properties?: unknown } } }).contributes : undefined;
  const properties = contributes && contributes.configuration ? contributes.configuration.properties : undefined;
  return typeof properties === 'object' && properties !== null ? Object.keys(properties) : [];
}

type ConfigResult = Extract<ResolveResult, { ok: true }> | { ok: false; errors: { message: string }[]; warnings: Diagnostic[] };

/** An event of the engine, re-emitted with its name. */
// What a current Claude Code accepts; used until the real `claude --help` has been read.
const DEFAULT_FLAGS = ['--include-partial-messages', '--tools', '--setting-sources', '--max-budget-usd', '--max-turns', '--json-schema', '--name', '--effort', '--mcp-config', '--strict-mcp-config'];

const settings = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('claudestrator');

async function workspaceRoot(): Promise<string | null> {
  const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  const configured = settings().get<string>('workspaceFolder');
  if (configured) {
    const p = expand(configured);
    return path.isAbsolute(configured) || configured.startsWith('~') ? p : folders.length ? path.resolve(folders[0]!, configured) : p;
  }
  // Prefer a folder that already has a Claudestrator config.
  for (const f of folders) {
    if (await exists(projectConfigFile(f))) return f;
  }
  return folders[0] || null;
}

interface PermissionReplyArgs {
  requestId: string;
  allow: boolean;
  message?: string | undefined;
}

class Orchestrator {
  context: vscode.ExtensionContext;
  hooks: HookServer;
  /** Claude Code sessions in the terminals opened from here, with what each is doing. */
  terminals: TerminalSessions;
  health: Health | null;
  engine: Engine | null;
  /** Engines replaced while their tasks ran (the workspace folder changed): kept until those end, so closing the window stops them too. */
  retired: Engine[] = [];
  root: string | null;
  token: string | undefined;
  /** Bitbucket Cloud's API token, from VS Code's secret storage. */
  bitbucketToken: string | undefined;
  /** The Telegram bot's token, and the bot it runs (remote.ts): one per process with a token, one of which polls. */
  telegramToken: string | undefined;
  telegram: TelegramRemote | null = null;
  watchers: vscode.Disposable[];
  _onDidChange: vscode.EventEmitter<void>;
  onDidChange: vscode.Event<void>;
  _onDidChangeConfig: vscode.EventEmitter<void>;
  onDidChangeConfig: vscode.Event<void>;
  _onEngine: vscode.EventEmitter<EngineEvent>;
  onEngine: vscode.Event<EngineEvent>;
  mcp: McpState;
  /** The background engine this window hands its tasks to (`claudestrator.background`), and the questions its agents wait on. */
  background: DaemonClient | null = null;
  remotePermissions = new Map<string, PermissionRequest>();
  /** Your other machines, where the host reaches them over ssh (the desktop app); null elsewhere. */
  machines: Machines | null = null;
  /** The MCP server a terminal session started from here reaches Claudestrator through; started with the first one. */
  bridge: BridgeServer | null = null;
  mcpLogins: Map<string, McpLogin>;
  auth: Map<string, AuthInfo>;
  claudeLoginTerminal: vscode.Terminal | null;
  lastAccount: string | null | undefined;
  configSub: vscode.Disposable | undefined;
  ready: Promise<Health> | undefined;
  defaults: Defaults | null | undefined;
  defaultsKey: string | undefined;
  /** The health probe running now, and the defaults asked of the CLI now (by their key): one of each at a time. */
  checking: Promise<Health> | null = null;
  resolving: { key: string; run: Promise<Defaults | null | undefined> } | null = null;
  fireTimer: NodeJS.Timeout | null | undefined;
  /** What waits on a terminal: ended with the orchestrator, not left polling past it. */
  #owned = new Set<vscode.Disposable>();
  /** What keeps the computer awake here, once looked for (with the health checks). */
  awakeTool: AwakeTool | null = null;
  /** The tasks that keep the computer awake while they run. */
  keepAwake = new KeepAwake({
    start: () => this.holdAwake(),
    running: (taskId) => this.engines().some((e) => e.isRunning(taskId)),
    now: () => Date.now(),
    later: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  });

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.hooks = new HookServer();
    this.terminals = new TerminalSessions(this.hooks, { get: () => context.workspaceState.get(TERMINAL_PORT), set: (port) => context.workspaceState.update(TERMINAL_PORT, port) });
    this.terminals.onDidChange(() => this.fire());
    this.terminals.onDidEmpty((kind) => void (kind === 'claude' && this.forgetBridge().catch(() => undefined)));
    this.health = null;
    this.engine = null;
    this.root = null;
    this.token = undefined;
    this.bitbucketToken = undefined;
    this.telegramToken = undefined;
    this.watchers = [];
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChange = this._onDidChange.event;
    this._onDidChangeConfig = new vscode.EventEmitter();
    this.onDidChangeConfig = this._onDidChangeConfig.event;
    this._onEngine = new vscode.EventEmitter();
    /** Engine events, re-emitted with their name: `{ name, data }`. */
    this.onEngine = this._onEngine.event;
    // What needs you goes to your phone too, from whichever process polls the bot.
    this.onEngine((e) => this.telegram?.onEvent(e));
    this.mcp = { servers: [], checking: false, checkedAt: null, error: null };
    this.mcpLogins = new Map();
    /** Claude Code sign-in per account folder: `{ loggedIn, email, plan }`, from `claude auth status`. */
    this.auth = new Map();
    this.claudeLoginTerminal = null;
  }

  /**
   * What a changed setting does, in every host: each tells this of its editor's settings. ctx-man switches the account
   * by writing settings; it is followed unless an account is chosen here.
   */
  watchSettings(): void {
    this.lastAccount = this.accountChoice().dir;
    this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudestrator.workspaceFolder')) void this.rebuild();
      if (e.affectsConfiguration('claudestrator.claudePath')) this.runAside(this.refreshHealth(), 'Finding Claude Code');
      else if (e.affectsConfiguration('claudestrator.settingSources')) this.runAside(this.refreshDefaults(true), 'Reading the models and defaults');
      if (e.affectsConfiguration('claudestrator.background')) this.attachBackground();
      // The fields of your server are saved one by one: the tunnel changes once they all are.
      if (['telegramTunnel', 'telegramTunnelHost', 'telegramTunnelUrl', 'telegramTunnelPort'].some((k) => e.affectsConfiguration(`claudestrator.${k}`))) {
        clearTimeout(this.tunnelTimer);
        this.tunnelTimer = setTimeout(() => this.telegram?.setTunnel(tunnelKind(this.telegramTunnel(), this.telegramServer())), 500);
      }
      else if (this.background && ['claudestrator', ...ENGINE_SETTINGS(process.platform)].some((k) => e.affectsConfiguration(k))) this.background.pushSettings();
      if (!['claudestrator.claudeConfigDir', 'terminal.integrated.env', 'claudeCode.environmentVariables'].some((k) => e.affectsConfiguration(k))) return;
      const dir = this.accountChoice().dir;
      if (dir === this.lastAccount) return;
      this.lastAccount = dir;
      this.onAccountChanged();
    });
  }

  async init(): Promise<void> {
    this.watchSettings();
    // The guard's server starts with the first agent (Engine.guardListening), not with VS Code: unless the terminals
    // this window opened before a reload still post to it.
    // Before anything else listens: a port the system picks must not take the one they post to.
    await this.terminals.resume().catch(() => undefined);
    await this.resumeBridge().catch(() => undefined);
    await this.reloadSecrets();
    // No processes at activation: the health checks (and the model, sign-in and MCP checks after them) start the
    // first time something needs them, see ensureReady.
    await this.rebuild();
  }

  /** Reads the Atlassian, Bitbucket and Telegram tokens from the secret storage again (the background engine's changed). */
  async reloadSecrets(): Promise<void> {
    this.token = await this.context.secrets.get(SECRET_KEY);
    this.bitbucketToken = await this.context.secrets.get(BITBUCKET_SECRET_KEY);
    this.telegramToken = await this.context.secrets.get(TELEGRAM_SECRET_KEY);
    this.syncTelegram();
  }

  /** The tunnel program to the phone, as the settings say. */
  telegramTunnel(): TunnelChoice {
    const v = settings().get('telegramTunnel');
    return v === 'ngrok' || v === 'ssh' ? v : 'cloudflared';
  }

  /** Your own server, for the ssh tunnel, as the settings say. */
  telegramServer(): ServerTunnel {
    const s = settings();
    const port = s.get('telegramTunnelPort');
    return { host: String(s.get('telegramTunnelHost') || '').trim(), url: String(s.get('telegramTunnelUrl') || '').trim(), port: typeof port === 'number' && Number.isInteger(port) ? port : 8787 };
  }

  /** The bot for the token there is now: another token starts it again, none stops it. */
  syncTelegram(): void {
    const token = this.telegramToken;
    if (this.telegramFor === token) return;
    this.telegram?.dispose();
    this.telegram = null;
    this.telegramFor = token;
    if (token) void this.startTelegram(token).catch((e: Error) => this._onEngine.fire({ name: 'log', data: { level: 'warn', message: `Telegram: ${e.message}` } }));
  }

  /** The bot, with the dashboard for the phone where this build has the page (the background engine and JetBrains may not). */
  async startTelegram(token: string): Promise<void> {
    // Loaded here: the phone's page session is the panel's, which needs this module loaded first.
    const built = await exists(path.join(this.context.extensionPath, 'dist', 'page', 'telegram.js'));
    const phone = built ? await import('./remote-page') : null;
    if (this.telegramFor !== token || this.telegram) return;
    const engine = this.botEngine();
    const page = phone ? phone.phoneOpener(this) : null;
    /** This window's folder as the bot and the phone have it: the same object while the folder is the same. */
    let local: { root: string; provider: WorkspaceProvider } | null = null;
    this.telegram = new TelegramRemote({
      token,
      home: os.homedir(),
      local: () => {
        const root = this.root;
        if (!root) return null;
        if (local?.root !== root) local = { root, provider: { workspace: workspaceOf(root), engine, page } };
        return local.provider;
      },
      files: phone ? phone.phoneFiles(this) : null,
      tunnel: tunnelKind(this.telegramTunnel(), this.telegramServer()),
      findTunnel: (command) => which(command, (this.health && this.health.PATH) || getChildEnv().PATH),
      log: (level, message) => this._onEngine.fire({ name: 'log', data: { level, message } }),
    });
  }

  /** The token the bot of now runs with. */
  telegramFor: string | undefined;
  /** A change of the tunnel's settings, applied once they settle. */
  tunnelTimer: NodeJS.Timeout | undefined;

  /** What the bot does to the engine: the bridge's operations (after the health checks, for what runs an agent), and the agents' questions. */
  botEngine(): BotEngine {
    const ops = engineOps(() => this.engine);
    const ready = async (): Promise<void> => {
      await this.ensureReady();
    };
    return {
      ops: {
        scenarios: () => ops.scenarios(),
        tasks: () => ops.tasks(),
        task: (taskId) => ops.task(taskId),
        stop: (taskId) => ops.stop(taskId),
        start: async (args) => (await ready(), ops.start(args)),
        answer: async (args) => (await ready(), ops.answer(args)),
        resume: async (taskId) => (await ready(), ops.resume(taskId)),
      },
      permissionReply: (requestId, allow) => this.permissionReply({ requestId, allow }),
    };
  }

  /** Saves the bot's token once Telegram knows it; an empty one forgets it, and the bot stops. */
  async saveTelegram(token: string): Promise<void> {
    const t = token.trim();
    if (t) {
      if (botIdOf(t) === null) throw new Error('That is not a bot token: @BotFather gives one like 123456789:AAH…');
      try {
        parseMe(await httpTelegram(t).call('getMe', {}));
      } catch (e) {
        if (e instanceof TelegramError && (e.code === 401 || e.code === 404)) throw new Error('Telegram does not know this token: copy it again from @BotFather');
        throw e;
      }
      await this.context.secrets.store(TELEGRAM_SECRET_KEY, t);
    } else await this.context.secrets.delete(TELEGRAM_SECRET_KEY);
    this.telegramToken = t || undefined;
    this.syncTelegram();
    this.background?.pushSettings();
  }

  /** The bot as the settings show it: its name, whom it answers, a code not yet sent. */
  async telegramSettings(): Promise<TelegramSettings> {
    const botId = this.telegramToken ? botIdOf(this.telegramToken) : null;
    const state = await new PairingFile(os.homedir()).read();
    const paired = botId === null ? null : pairedWith(state, botId);
    const p = state.pending;
    const code = p && p.botId === botId && p.expiresAt > Date.now() ? { code: p.code, expiresAt: p.expiresAt } : null;
    return { hasToken: Boolean(this.telegramToken), bot: this.telegram?.me?.username ?? null, paired: paired ? paired.name : null, code, state: this.telegram?.state ?? null, app: this.telegram?.app ?? null, tunnel: this.telegramTunnel(), server: this.telegramServer() };
  }

  /** A code to send the bot; whoever it answered, it answers no more until the code is sent. */
  async telegramPair(): Promise<TelegramCode> {
    const botId = this.telegramToken ? botIdOf(this.telegramToken) : null;
    if (botId === null) throw new Error('Save the bot token first');
    const pending = newCode({ botId, now: Date.now() });
    await new PairingFile(os.homedir()).write({ paired: null, pending });
    return { code: pending.code, expiresAt: pending.expiresAt };
  }

  async telegramUnpair(): Promise<void> {
    await new PairingFile(os.homedir()).write({ paired: null, pending: null });
  }

  /**
   * Probes the CLI, git and gh again. A call while a probe runs gets that probe: a setting changed from the dashboard
   * asks once from the panel and once from the settings listener.
   */
  refreshHealth(): Promise<Health> {
    if (this.checking) return this.checking;
    const run = this.checkHealth().finally(() => {
      if (this.checking === run) this.checking = null;
    });
    this.checking = run;
    this.ready = run;
    return run;
  }

  private async checkHealth(): Promise<Health> {
    const s = settings();
    try {
      this.health = await probe({ claudePath: s.get<string>('claudePath') as string });
      setChildEnv(this.health.env!);
      this.runAside(this.refreshDefaults(true), 'Reading the models and defaults');
      this.runAside(this.refreshAuth(), 'Reading the Claude accounts');
      if (!this.mcp.checkedAt) void this.refreshMcp();
      await this.checkAwake();
    } catch (e) {
      this.health = { error: (e as Error).message, claude: { ok: false, error: (e as Error).message }, git: {}, gh: {}, glab: {} };
    }
    this.fire();
    return this.health;
  }

  /** Looks for the tool that keeps the computer awake, on the PATH a terminal has. */
  async checkAwake(): Promise<AwakeTool> {
    const PATH = (this.health && this.health.PATH) || getChildEnv().PATH;
    this.awakeTool = await findAwakeTool({ platform: process.platform, which: (cmd) => which(cmd, PATH) });
    this.fire();
    return this.awakeTool;
  }

  /** Starts the tool, which ends with this process; null when there is none (a task's choice then holds nothing). */
  private holdAwake(): Held | null {
    const tool = this.awakeTool;
    if (!tool || !tool.name || !tool.path) return null;
    const child = spawn(tool.path, awakeArgs(tool.name, process.pid), { stdio: 'ignore' });
    child.on('error', (e) => this._onEngine.fire({ name: 'log', data: { level: 'warn', message: `${tool.name} did not start, so the computer may sleep: ${e.message}` } }));
    return { kill: () => void child.kill(), onExit: (fn) => void child.once('exit', fn).once('error', fn) };
  }

  /**
   * Opens a terminal with the command that installs the tool (Linux), for you to run: it asks for your password. The
   * tool is looked for again when the terminal closes.
   */
  installAwake(): void {
    const command = this.awakeTool && this.awakeTool.install;
    if (!command) throw new Error('There is nothing to install here');
    const terminal = vscode.window.createTerminal({ name: 'Install systemd-inhibit', iconPath: new vscode.ThemeIcon('coffee') });
    terminal.show();
    terminal.sendText(command);
    const sub = vscode.window.onDidCloseTerminal((t) => {
      if (t !== terminal) return;
      owner.dispose();
      void this.checkAwake();
    });
    const owner = this.own(() => sub.dispose());
  }

  /** Registers what must stop with the orchestrator; disposing the result stops it at once, and only once. */
  own(stop: () => void): vscode.Disposable {
    const owner: vscode.Disposable = { dispose: () => this.#owned.delete(owner) && stop() };
    this.#owned.add(owner);
    return owner;
  }

  /**
   * Calls `ended` once with the terminal's exit code (undefined: it was closed without one), when its process ends or
   * the terminal closes. exitStatus is set when the process ends, even while the terminal stays open.
   */
  untilEnded(terminal: vscode.Terminal, ended: (code: number | undefined) => void): void {
    const end = (code: number | undefined): void => {
      owner.dispose();
      ended(code);
    };
    const poll = setInterval(() => terminal.exitStatus && end(terminal.exitStatus.code), 1000);
    const sub = vscode.window.onDidCloseTerminal((t) => t === terminal && end(t.exitStatus ? t.exitStatus.code : undefined));
    const owner = this.own(() => {
      clearInterval(poll);
      sub.dispose();
    });
  }

  /** The health checks, run the first time they are needed (a task, the dashboard, a command) and then kept. */
  async ensureReady(): Promise<void> {
    await (this.ready ?? this.refreshHealth());
  }

  /** (Re)creates the engine for the current workspace root. Running tasks of the old one keep going. */
  /** Rebuilds run one after another, each with the workspace as it is when its turn comes. */
  rebuilding: Promise<void> = Promise.resolve();

  rebuild(): Promise<void> {
    const run = this.rebuilding.then(() => this.rebuildNow());
    this.rebuilding = run.catch(() => undefined);
    return run;
  }

  private async rebuildNow(): Promise<void> {
    const root = await workspaceRoot();
    // Where its tasks are: the work directory, or the workspace's .orch while that holds tasks (until they move).
    const layout = root ? await resolveLayout({ workspace: root }) : null;
    if (this.engine && root === this.root && layout && layout.root === this.engine.layout.root) return;
    // Another folder: the bot and the phone have this one now. The same one whose tasks moved stays theirs.
    if (root !== this.root) this.telegram?.workspaceChanged();
    this.root = root;
    this.disposeWatchers();
    if (this.engine && this.engine.running.size) this.retired.push(this.engine);
    if (!root || !layout) {
      this.engine = null;
      this.fire();
      return;
    }
    const runner = new ClaudeRunner({
      command: () => (this.health && this.health.claude && this.health.claude.path) || expand(settings().get<string>('claudePath') || '') || 'claude',
      version: () => (this.health && this.health.claude ? this.health.claude.version : undefined),
      flags: () => new Set((this.health && this.health.claude && this.health.claude.flags) || DEFAULT_FLAGS),
      settingSources: () => settings().get<string[]>('settingSources') || null,
      mcpConfig: () => mcp.writeUserMcpConfig(this.agentMcpFile(), this.agentEnv().CLAUDE_CONFIG_DIR),
      mcpServers: () => this.mcpServerNames(),
      env: (): NodeJS.ProcessEnv => {
        const dir = this.accountChoice().dir;
        return dir ? { CLAUDE_CONFIG_DIR: dir } : {};
      },
    });
    // Which finished tasks you have opened: this machine's, per workspace folder, as the account limits are.
    const seenKey = `claudestrator.seen:${root}`;
    const seen = new SeenTasks({ get: () => this.context.globalState.get(seenKey), set: (v) => this.context.globalState.update(seenKey, v) });
    seen.onChange(() => this.fire());
    this.engine = new Engine({
      workspace: root,
      layout,
      runner,
      hooks: this.hooks,
      seen,
      // The account its sessions start under, as the runner's env names it.
      account: () => this.accountChoice().dir || '',
      atlassian: () => this.atlassian(),
      bitbucket: () => this.bitbucket(),
      mcpIntake: (tracker) => this.mcpIntakeServer(tracker),
      askPermissions: () => settings().get('askPermissions') === true,
      secretFiles: () => this.secretFiles(),
    });
    const engine = this.engine;
    for (const name of ['changed', 'output', 'live', 'log', 'checkpoint', 'finished', 'permission', 'permissionDone', 'limits']) {
      engine.on(name, (data: object) => {
        if (name === 'changed' && engine !== this.engine && !engine.running.size) this.retired = this.retired.filter((e) => e !== engine);
        // The engine is a plain EventEmitter; what it emits under each name is EngineEvent's.
        this._onEngine.fire({ name, data } as EngineEvent);
        // The same windows again (each agent session reports them) change nothing: no write, no reload of the page.
        if (name === 'limits') {
          const key = this.limitsKey();
          const before = this.context.globalState.get<StoredLimits>(key);
          if (before && before.source === 'agents' && sameWindows(before, data as StoredLimits)) return;
          void this.context.globalState.update(key, { ...data, source: 'agents' });
        }
        // What an agent is doing now goes to the page and the tree as it is (`live`); reading every task again is for
        // what changes them.
        if (['changed', 'permission', 'permissionDone', 'limits'].includes(name)) this.fire();
        // A task that starts or stops running holds the computer awake or lets it go; a finished one is done with it.
        if (name === 'finished') this.keepAwake.drop((data as { taskId: string }).taskId);
        else if (name === 'changed') this.keepAwake.sync();
      });
    }
    // A write found its task's folder gone: deleted, or moved by a Move the watcher did not see. This window looks again.
    engine.on('gone', () => {
      if (engine === this.engine) this.runAside(this.rebuild(), 'Finding where the tasks are');
    });
    this.watch(root, engine.layout);
    this.attachBackground();
    this.fire();
    this.runAside(this.askConfigApproval(engine), 'Checking the project config');
  }

  /** What a project's config asked for that was already put to you in this window, by folder and wording: it is not asked twice. */
  private readonly askedApproval = new Set<string>();

  /**
   * A repo someone else wrote can carry a config that loosens the sandbox or runs checks. None of it counts before you
   * say yes; until then the safe defaults apply and the dashboard says what waits.
   */
  async askConfigApproval(engine: Engine): Promise<void> {
    const pending = await engine.pendingConfigApproval();
    if (!pending.length || engine !== this.engine) return;
    const key = `${this.root}\n${pending.join('\n')}`;
    if (this.askedApproval.has(key)) return;
    this.askedApproval.add(key);
    const approve = 'Approve';
    const pick = await vscode.window.showWarningMessage(
      "Apply what this project's config loosens or runs?",
      { modal: true, detail: `${pending.map((line) => `• ${line}`).join('\n')}\n\nThese would be allowed or run on your machine with your permissions. Until you approve them, the safe defaults apply.` },
      approve,
    );
    if (pick !== approve) return;
    await engine.approveConfig();
    this._onDidChangeConfig.fire();
    this.fire();
  }

  /**
   * With `claudestrator.background` on, the current engine hands the tasks it starts, resumes or answers to the background
   * engine of its folder (one it cannot reach: they run here); off, they run in this window.
   */
  attachBackground(): void {
    if (this.background) this.background.dispose();
    this.background = null;
    this.clearRemotePermissions();
    const engine = this.engine;
    const root = this.root;
    if (!engine || !root) return;
    engine.backgroundPid = null;
    // The desktop app is its own background: it starts no other engine.
    const host = settings().get('background') === true ? this.engineHost() : null;
    if (!host || host === 'desktop') {
      engine.launcher = { launch: (taskId) => engine.runHere(taskId) };
      return;
    }
    const client = new DaemonClient({
      root,
      home: os.homedir(),
      version: this.context.extension.packageJSON.version,
      main: this.daemonMain(),
      extensionDir: this.context.extensionPath,
      host,
      snapshot: () => this.hostSnapshot(),
      onPush: (msg) => this.onBackground(engine, msg),
      onPid: (pid) => {
        engine.backgroundPid = pid;
        if (pid === null) this.clearRemotePermissions();
        // Questions its agents asked before this window connected.
        else
          void client.call({ method: 'permissions', params: {} }).then(
            (list) => {
              for (const p of list) this.remotePermissions.set(p.requestId, p);
              this.fire();
            },
            () => undefined
          );
        this.fire();
      },
      log: (level, message) => this._onEngine.fire({ name: 'log', data: { level, message: `[background] ${message}` } }),
      fallback: (taskId) => engine.runHere(taskId),
    });
    engine.launcher = client;
    this.background = client;
    client.watch();
  }

  /** Stops this build's background engine of the folder (SIGTERM: its tasks stop, and resume from the same step); what happened, in a line. */
  async stopBackground(): Promise<string> {
    const host = this.engineHost();
    if (!this.root || !host) return 'Open a folder first.';
    const real = await fs.promises.realpath(this.root);
    const info = await readInfo(daemonPaths({ home: os.homedir(), workspace: real, host, version: this.context.extension.packageJSON.version }));
    if (!info) return 'No background engine runs for this folder.';
    process.kill(info.pid, 'SIGTERM');
    return `The background engine (process ${info.pid}) stops. Its tasks resume from the same step when you resume them${settings().get('background') === true ? '; the next task you start starts it again' : ''}.`;
  }

  /** Whose engine this is: VS Code's, a JetBrains IDE's (the extension's code in its sidecar), or the desktop app's. */
  engineHost(): EngineHost | null {
    const name: unknown = this.context.extension.packageJSON.name;
    return name === 'claudestrator' ? 'vscode' : name === 'claudestrator-jetbrains' ? 'jetbrains' : name === 'claudestrator-desktop' ? 'desktop' : null;
  }

  /** The `claudestrator` launcher of this build: this host's Node and its command line; none where there is no background engine. */
  cliLauncher(): LauncherArgs | null {
    const host = this.engineHost();
    if (!host) return null;
    return {
      home: os.homedir(),
      platform: process.platform,
      localAppData: process.env.LOCALAPPDATA,
      node: process.execPath,
      script: path.join(this.context.extensionPath, 'dist', 'vscode', 'daemon', 'cli.js'),
      host,
      version: this.context.extension.packageJSON.version,
      // The desktop app has one Claudestrator directory: the command line's when it finds none from where it runs.
      workspace: host === 'desktop' ? this.root : null,
    };
  }

  /** The background engine's entry, in this build. */
  daemonMain(): string {
    return path.join(this.context.extensionPath, 'dist', 'vscode', 'daemon', 'main.js');
  }

  /** What the background engine gets of this window: the settings it reads and the secrets, as they are now. */
  async hostSnapshot(): Promise<{ settings: HostSettings; secrets: Secrets }> {
    const all = vscode.workspace.getConfiguration();
    const settings: HostSettings = {};
    for (const key of [...ownSettingKeys(this.context.extension.packageJSON), ...ENGINE_SETTINGS(process.platform)]) {
      const value = all.get(key);
      if (value !== undefined) settings[key] = value;
    }
    const secrets: Secrets = {};
    for (const key of [SECRET_KEY, BITBUCKET_SECRET_KEY, TELEGRAM_SECRET_KEY]) {
      const value = await this.context.secrets.get(key);
      if (value) secrets[key] = value;
    }
    return { settings, secrets };
  }

  /** What the background engine says: its agents' questions, its tasks that need you or are done, its log. */
  onBackground(engine: Engine, msg: FromDaemon): void {
    switch (msg.type) {
      case 'permission':
        this.remotePermissions.set(msg.request.requestId, msg.request);
        this._onEngine.fire({ name: 'permission', data: msg.request });
        return this.fire();
      case 'permissionDone':
        if (this.remotePermissions.delete(msg.requestId)) this._onEngine.fire({ name: 'permissionDone', data: msg.requestId });
        return this.fire();
      case 'checkpoint':
      case 'finished':
        void engine.svc.state(msg.taskId).then(
          (state) => {
            if (msg.type === 'finished') this._onEngine.fire({ name: 'finished', data: { taskId: msg.taskId, state } });
            else if (state.checkpoint) this._onEngine.fire({ name: 'checkpoint', data: { taskId: msg.taskId, checkpoint: state.checkpoint, title: state.spec ? state.spec.title : msg.taskId } });
          },
          () => undefined
        );
        return;
      case 'log':
        return this._onEngine.fire({ name: 'log', data: { level: msg.level, message: `[background] ${msg.message}`, ...(msg.taskId && { taskId: msg.taskId }) } });
      case 'welcome':
      case 'res':
        return;
      default: {
        const unknown: never = msg;
        void unknown;
      }
    }
  }

  /** Lets work run on its own: one that fails says so in the log rather than as a rejection nobody hears. */
  runAside(work: Promise<unknown>, what: string): void {
    work.catch((e: Error) => this._onEngine.fire({ name: 'log', data: { level: 'warn', message: `${what} failed: ${e.message}` } }));
  }

  clearRemotePermissions(): void {
    for (const id of this.remotePermissions.keys()) this._onEngine.fire({ name: 'permissionDone', data: id });
    this.remotePermissions.clear();
  }

  /** A message for a task's agent: here, or in the background engine that runs it. */
  async sendMessage(taskId: string, text: string): Promise<void> {
    const here = this.engines().find((e) => e.running.has(taskId));
    if (here || !this.background) return (here ?? this.engine!).sendMessage(taskId, text);
    await this.background.call({ method: 'message', params: { taskId, text } });
  }

  /** Keeps the computer awake while the task runs (null: none), here and in the background engine. */
  setAwake(taskId: string, awake: { minutes: number | null } | null): void {
    if (awake) this.keepAwake.want(taskId, awake.minutes);
    else this.keepAwake.drop(taskId);
    if (this.background) this.background.call({ method: 'awake', params: { taskId, minutes: awake ? awake.minutes : 0 } }).catch((e: Error) => this._onEngine.fire({ name: 'log', data: { level: 'warn', message: `[background] the computer may sleep while ${taskId} runs: ${e.message}`, taskId } }));
  }

  watch(root: string, layout: StateLayout): void {
    const base = vscode.Uri.file(root);
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    const changed = (): void => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(() => this.fire(), 300);
    };
    // The engine announces its own appends right away; the watcher is for the others (another window, the CLI).
    const elsewhere = (uri: vscode.Uri): void => {
      const engine = this.engine;
      if (!engine) return changed();
      const taskId = path.basename(path.dirname(uri.fsPath));
      void engine.svc.isOwnWrite(taskId).then((own) => {
        if (own) return;
        changed();
        void engine.changedElsewhere(taskId).catch(() => undefined);
      }, changed);
    };
    // From the tasks folder, not the project's: outside the workspace VS Code watches a pattern with folders in it
    // recursively, and the project's folder holds the worktrees, whole checkouts with their builds.
    const tasks = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(layout.tasks), '*/events.ndjson'));
    tasks.onDidChange(elsewhere);
    tasks.onDidCreate(elsewhere);
    tasks.onDidDelete(changed);
    // A task's folder going is reported as that folder, never the log inside it (VS Code and the shim alike): another
    // window's Delete, or its Move out of .orch, which this one follows.
    const folders = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(layout.tasks), '*'), true, true, false);
    folders.onDidDelete(() => {
      changed();
      if (layout.legacy && !stopped) this.runAside(this.rebuild(), 'Finding where the tasks are');
    });
    this.watchers.push(tasks, folders);
    let ctimer: NodeJS.Timeout | undefined;
    const configChanged = (): void => {
      if (stopped) return;
      clearTimeout(ctimer);
      ctimer = setTimeout(() => {
        this._onDidChangeConfig.fire();
        this.runAside(this.refreshDefaults(), 'Reading the models and defaults');
        if (this.engine) this.runAside(this.askConfigApproval(this.engine), 'Checking the project config');
      }, 200);
    };
    const cfg = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, '.claudestrator/**'));
    cfg.onDidChange(configChanged);
    cfg.onDidCreate(configChanged);
    cfg.onDidDelete(configChanged);
    // Your own config says where the work directory is (workDir): the engine goes where it says, as every other
    // window, the background engine and the config's snapshots do, not where it was when the window opened.
    let utimer: NodeJS.Timeout | undefined;
    const userChanged = (): void => {
      if (stopped) return;
      clearTimeout(utimer);
      utimer = setTimeout(() => this.runAside(this.rebuild(), 'Finding where the tasks are'), 200);
    };
    const mine = userConfigFile(os.homedir());
    const user = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(mine)), path.basename(mine)));
    user.onDidChange(userChanged);
    user.onDidCreate(userChanged);
    user.onDidDelete(userChanged);
    // The debounce timers end with the watchers: a refresh for a root that was left, or for a disposed orchestrator, never fires.
    const timers: vscode.Disposable = {
      dispose: () => {
        stopped = true;
        clearTimeout(timer);
        clearTimeout(ctimer);
        clearTimeout(utimer);
      },
    };
    this.watchers.push(cfg, user, timers);
  }

  disposeWatchers(): void {
    this.watchers.forEach((w) => w.dispose());
    this.watchers = [];
  }

  /** Coalesces bursts (streaming output, gate progress) into one UI refresh. */
  fire(): void {
    if (this.fireTimer) return;
    this.fireTimer = setTimeout(() => {
      this.fireTimer = null;
      this.#changes++;
      this._onDidChange.fire();
    }, 120);
  }

  /** How many refreshes have been fired: cards read before the latest are not reused. */
  #changes = 0;
  /** The cards read for the latest refresh, while they are fresh enough to share. */
  #cards: { engine: Engine; changes: number; at: number; value: Promise<view.Card[]> } | null = null;

  /**
   * Every task as a card. The task list, the dashboard and the quick pick all refresh on one change: they share one
   * reading of the tasks, for CARDS_MS, rather than each list every task and summarise it again.
   */
  cards(): Promise<view.Card[]> {
    const engine = this.engine;
    if (!engine) return Promise.resolve([]);
    const hit = this.#cards;
    if (hit && hit.engine === engine && hit.changes === this.#changes && Date.now() - hit.at < CARDS_MS) return hit.value;
    const value = this.list().then((entries) => Promise.all(entries.map((entry) => view.summary(engine, entry))));
    const entry = { engine, changes: this.#changes, at: Date.now(), value };
    this.#cards = entry;
    // A reading that failed (a task deleted while it was read) is not shared: the next caller reads again.
    value.catch(() => {
      if (this.#cards === entry) this.#cards = null;
    });
    return value;
  }

  /** The config folder of the agents' account (where its status-line snapshots live). */
  accountDir(): string {
    return this.accountChoice().shownDir;
  }

  limitsKey(): string {
    return `claudestrator.limits:${this.accountDir()}`;
  }

  /**
   * The account's 5-hour and weekly limits: whichever is newer of what agents last reported and the account's
   * newest status-line snapshot. A window whose reset time has passed is reported as fresh (0%).
   */
  async limits(): Promise<StoredLimits | null> {
    const stored = this.context.globalState.get<StoredLimits>(this.limitsKey());
    const snap: StatuslineSnapshot | null = await statuslineSnapshot(this.accountDir());
    const best = ([stored, snap].filter(Boolean) as StoredLimits[]).sort((a, b) => (b.at || 0) - (a.at || 0))[0];
    if (!best) return null;
    const now = Date.now() / 1000;
    const fresh = (w: LimitWindow | undefined): LimitWindow | undefined => (w && w.resetsAt && w.resetsAt < now ? { pct: 0, resetsAt: undefined, reset: true } : w);
    return { ...best, fiveHour: fresh(best.fiveHour), sevenDay: fresh(best.sevenDay) };
  }

  /**
   * What "default" model and effort really are for this account and settings, per model the agents use.
   * Asked from the CLI (no model request); refreshed when the account, settings sources or agents' models change.
   */
  async refreshDefaults(force?: boolean): Promise<Defaults | null | undefined> {
    if (!this.root || !this.health || !this.health.claude || !this.health.claude.ok) return this.defaults;
    const r = await this.config();
    const aliases = ['inherit', ...(r.ok ? Object.values(r.config.agents).map((a) => a.model) : [])];
    const sources = settings().get<string[]>('settingSources') || null;
    const dir = this.accountChoice().dir;
    const key = JSON.stringify([this.root, dir, sources, [...new Set(aliases)].sort()]);
    if (!force && key === this.defaultsKey) return this.defaults;
    if (this.resolving && this.resolving.key === key) return this.resolving.run;
    this.defaultsKey = key;
    const env = this.agentEnv();
    const command = this.health.claude.path as string;
    const root = this.root;
    const run = (async () => {
      const d = await resolveDefaults({ command, cwd: root, env, settingSources: sources, aliases });
      if (d && key === this.defaultsKey) {
        this.defaults = d;
        this._onDidChangeConfig.fire();
        this.fire();
      }
      return this.defaults;
    })().finally(() => {
      if (this.resolving && this.resolving.run === run) this.resolving = null;
    });
    this.resolving = { key, run };
    return run;
  }

  /**
   * The Claude Code account (config folder) the agents, MCP checks and limits use, and where that choice comes from:
   * this extension's setting, then the account ctx-man made active for VS Code terminals or the Claude Code
   * extension, then VS Code's own environment, else the default (~/.claude with ~/.claude.json).
   */
  accountChoice(): AccountChoice {
    const platform = ({ darwin: 'osx', win32: 'windows' } as Record<string, string>)[process.platform] || 'linux';
    const all = vscode.workspace.getConfiguration();
    const fromExtension = (all.get<{ name?: string; value?: string }[]>('claudeCode.environmentVariables') || []).find((e) => e && e.name === 'CLAUDE_CONFIG_DIR');
    const candidates: [string, string | undefined, string][] = [
      ['setting', settings().get<string>('claudeConfigDir'), 'chosen here'],
      ['terminals', (all.get<Record<string, string>>(`terminal.integrated.env.${platform}`) || {}).CLAUDE_CONFIG_DIR, 'active for VS Code terminals (ctx-man)'],
      ['claude-code', fromExtension && fromExtension.value, 'set for the Claude Code extension'],
      ['environment', process.env.CLAUDE_CONFIG_DIR, 'VS Code was started with CLAUDE_CONFIG_DIR'],
    ];
    const hit = candidates.find(([, v]) => v);
    const dir = hit ? path.resolve(expand(hit[1]!)) : null;
    const shownDir = dir || path.join(os.homedir(), '.claude');
    return { dir, shownDir, label: accountLabel(shownDir), source: hit ? hit[0] : 'default', sourceText: hit ? hit[2] : 'no account chosen: the default ~/.claude' };
  }

  /** The account with its email (from its config files) and what `claude auth status` said about it. */
  async account(): Promise<Account> {
    const choice = this.accountChoice();
    const email = (await claudeAccounts()).find((a) => a.dir === choice.shownDir)?.email;
    const auth = this.auth.get(choice.shownDir);
    return { ...(auth && { loggedIn: auth.loggedIn, ...(auth.plan && { plan: auth.plan }) }), ...choice, ...(email && { email }) };
  }

  /** Every Claude Code account on this machine, without the ones hidden in ctx-man. */
  async accounts(): Promise<AccountEntry[]> {
    const hidden = vscode.workspace.getConfiguration('ctxMan').get<string[]>('hiddenAccounts') || [];
    const removed = this.removedAccounts();
    const current = this.accountChoice().shownDir;
    return (await claudeAccounts())
      .filter((a) => a.dir === current || (!removed.includes(a.dir) && !hidden.some((h) => h === a.label || path.resolve(expand(h)) === a.dir)))
      .map((a) => {
        const auth = this.auth.get(a.dir);
        return { ...a, current: a.dir === current, ...(auth && { loggedIn: auth.loggedIn, ...(auth.email && { email: auth.email }), ...(auth.plan && { plan: auth.plan }) }) };
      });
  }

  /** `claude auth status` for every account (local, no request to a model). */
  async refreshAuth(): Promise<void> {
    if (!this.health || !this.health.claude || !this.health.claude.ok) return;
    const home = path.join(os.homedir(), '.claude');
    const base = { ...getChildEnv() };
    delete base.ELECTRON_RUN_AS_NODE;
    await Promise.all(
      (await claudeAccounts()).map(async (a) => {
        const env: NodeJS.ProcessEnv = { ...base };
        // The default account is the one without CLAUDE_CONFIG_DIR (its config is ~/.claude.json).
        if (a.dir === home) delete env.CLAUDE_CONFIG_DIR;
        else env.CLAUDE_CONFIG_DIR = a.dir;
        const r = await exec(this.claudeCommand(), ['auth', 'status', '--json'], { cwd: os.homedir(), env, timeoutMs: 20000 });
        try {
          const j: unknown = JSON.parse(r.stdout);
          if (typeof j !== 'object' || j === null) return;
          const { loggedIn, email, subscriptionType } = j as Record<string, unknown>;
          this.auth.set(a.dir, { loggedIn: loggedIn === true, ...(typeof email === 'string' && email && { email }), ...(typeof subscriptionType === 'string' && subscriptionType && { plan: subscriptionType }) });
        } catch {
          // an older CLI without `auth status`: leave the state unknown
        }
      })
    );
    this.fire();
  }

  /**
   * `claude auth login` for the agents' account, in a terminal (it opens the browser and may ask for a code).
   * `then` hears whether it ended signed in.
   */
  claudeLogin(then?: (ok: boolean) => unknown): void {
    if (this.claudeLoginTerminal && !this.claudeLoginTerminal.exitStatus) return this.claudeLoginTerminal.show();
    const { dir, label } = this.accountChoice();
    const terminal = vscode.window.createTerminal({ name: `Claude sign-in · ${label}`, shellPath: this.claudeCommand(), shellArgs: ['auth', 'login'], cwd: os.homedir(), env: { PATH: getChildEnv().PATH, CLAUDE_CONFIG_DIR: dir || null }, iconPath: new vscode.ThemeIcon('account') });
    terminal.show();
    this.claudeLoginTerminal = terminal;
    this.untilEnded(terminal, () => {
      this.claudeLoginTerminal = null;
      this.runAside(
        this.refreshAuth().then(async () => {
          const account = await this.account();
          const ok = account.loggedIn === true;
          this._onEngine.fire({ name: 'mcpLogin', data: { ok, kind: ok ? 'ok' : 'info', message: ok ? `Signed in to Claude as ${account.email || account.label}` : 'The Claude sign-in did not finish' } });
          if (ok) this.onAccountChanged();
          if (then) await then(ok);
        }),
        'Checking the Claude sign-in'
      );
    });
  }

  /** The folders of accounts removed here. */
  removedAccounts(): string[] {
    const stored: unknown = this.context.globalState.get(HIDDEN_ACCOUNTS);
    return Array.isArray(stored) ? stored.filter((d): d is string => typeof d === 'string') : [];
  }

  /**
   * Signs out of an account in each of its folders (`claude auth logout`) and leaves those folders off the lists; they
   * stay on disk, with their sessions and settings. Agents that ran under it move to another signed-in account.
   */
  async removeAccount(dirs: string[]): Promise<void> {
    const listed = await this.accounts();
    const gone = dirs.filter((d) => listed.some((a) => a.dir === d));
    if (!gone.length) throw new Error('No such Claude Code account here');
    await this.ensureReady();
    const home = path.join(os.homedir(), '.claude');
    const base = { ...getChildEnv() };
    delete base.ELECTRON_RUN_AS_NODE;
    for (const dir of gone) {
      const env: NodeJS.ProcessEnv = { ...base };
      // The default account is the one without CLAUDE_CONFIG_DIR, as in refreshAuth.
      if (dir === home) delete env.CLAUDE_CONFIG_DIR;
      else env.CLAUDE_CONFIG_DIR = dir;
      const r = await exec(this.claudeCommand(), ['auth', 'logout'], { cwd: os.homedir(), env, timeoutMs: 20000 });
      if (r.code !== 0) throw new Error(`Could not sign out in ${dir}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
      this.auth.delete(dir);
    }
    await this.context.globalState.update(HIDDEN_ACCOUNTS, [...new Set([...this.removedAccounts(), ...gone])]);
    if (gone.includes(this.accountChoice().shownDir)) {
      const next = listed.find((a) => !gone.includes(a.dir) && a.loggedIn);
      await this.setAccount(next ? next.dir : '');
    }
    this.fire();
  }

  /** Whether a Claude sign-in runs in a terminal now. */
  get signingIn(): boolean {
    return Boolean(this.claudeLoginTerminal && !this.claudeLoginTerminal.exitStatus);
  }

  /** Ends the sign-in running now: its terminal closes, and the account is checked again. */
  cancelClaudeLogin(): void {
    this.claudeLoginTerminal?.dispose();
  }

  /**
   * A new account: the next free `~/.claude-<n>` (Claude Code's config folder for it), made the agents' account and
   * signed in to. A sign-in that does not finish puts the account back as it was, and the folder, still empty, goes.
   */
  async addAccount(home: string = os.homedir()): Promise<string> {
    if (this.signingIn) throw new Error('A Claude sign-in is open already: finish it, or cancel it first');
    const taken = new Set((await claudeAccounts()).map((a) => a.dir));
    let dir = '';
    for (let n = 2; !dir; n++) {
      const candidate = path.join(home, `.claude-${n}`);
      if (!taken.has(candidate) && !(await exists(candidate))) dir = candidate;
    }
    const before = settings().get<string>('claudeConfigDir') || '';
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await this.setAccount(dir);
    this.claudeLogin(async (ok) => {
      if (ok) return;
      await this.setAccount(before);
      await fs.promises.rmdir(dir).catch(() => undefined); // not empty: the sign-in wrote something, which stays
    });
    return dir;
  }

  /** The configuration listener above picks the change up. */
  async setAccount(dir?: string | null): Promise<void> {
    await settings().update('claudeConfigDir', dir || '', vscode.ConfigurationTarget.Global);
  }

  /** A new account means other MCP servers, limits and defaults. */
  onAccountChanged(): void {
    this.mcp = { servers: [], checking: false, checkedAt: null, error: null };
    this.runAside(this.refreshAuth(), 'Reading the Claude accounts');
    this.runAside(this.refreshDefaults(true), 'Reading the models and defaults');
    void this.refreshMcp();
    this.fire();
  }

  /** The environment Claude Code runs in for the agents: login-shell PATH and their account. */
  /** The MCP configs this window writes, with the other windows': one folder, which no agent reads. */
  mcpDir(): string {
    return path.join(this.context.globalStorageUri.fsPath, 'mcp');
  }

  /**
   * The account's MCP servers for the agents (`--mcp-config`), with their tokens: the agents themselves never read it.
   * One per workspace and account: another window, with another account, writes its own.
   */
  agentMcpFile(): string {
    const key = crypto.createHash('sha256').update(`${this.root ?? ''}\0${this.accountChoice().dir ?? ''}`).digest('hex').slice(0, 16);
    return path.join(this.mcpDir(), `agent-${key}.json`);
  }

  /** Files no agent reads: the account's MCP servers carry tokens, and an agent with the bridge's could start tasks of its own. */
  secretFiles(): string[] {
    return [this.mcpDir()];
  }

  /** A Claude terminal's MCP config: the bridge's address and token, by the bridge's port (one per window). */
  terminalMcpFile(port: number): string {
    return path.join(this.mcpDir(), `terminal-${port}.json`);
  }

  /** After a reload: the bridge where this window's Claude terminals still reach it, while one is open. */
  async resumeBridge(): Promise<void> {
    // What a version before the folder wrote, outside it: agents could read it.
    for (const old of ['agent-mcp.json', 'terminal-mcp.json']) await fs.promises.rm(path.join(this.context.globalStorageUri.fsPath, old), { force: true });
    if (!this.terminals.alive('claude')) return this.forgetBridge();
    const port = this.context.workspaceState.get(BRIDGE_PORT);
    const token = await this.context.secrets.get(BRIDGE_SECRET_KEY);
    if (typeof port !== 'number' || !token) return;
    this.bridge = this.bridge || new BridgeServer(engineOps(() => this.engine));
    await this.bridge.listen({ port, token });
  }

  /** No Claude terminal is open: where they reached the bridge is no longer kept, nor their config. */
  async forgetBridge(): Promise<void> {
    const port = this.context.workspaceState.get(BRIDGE_PORT);
    if (typeof port === 'number') await fs.promises.rm(this.terminalMcpFile(port), { force: true });
    await this.context.workspaceState.update(BRIDGE_PORT, undefined);
    await this.context.secrets.delete(BRIDGE_SECRET_KEY);
  }

  /**
   * Claude Code in a terminal, with Claudestrator in context: told of the workspace's repos, agents, scenarios and
   * tasks, with its agents as subagents, and the bridge to start and follow tasks. In the workspace folder, under the
   * agents' account.
   */
  async openClaudeTerminal(): Promise<void> {
    const root = this.root;
    if (!root || !this.engine) throw new Error('Open a workspace folder first');
    await this.ensureReady();
    const r = await this.config();
    if (!r.ok) throw new Error(`The config has errors: ${r.errors.map((e) => e.message).join('; ')}`);
    const ops = engineOps(() => this.engine);
    this.bridge = this.bridge || new BridgeServer(ops);
    const remembered = this.context.workspaceState.get(BRIDGE_PORT);
    const reach = await this.bridge.listen({ port: typeof remembered === 'number' ? remembered : undefined, token: await this.context.secrets.get(BRIDGE_SECRET_KEY) });
    const port = this.bridge.port()!;
    const file = this.terminalMcpFile(port);
    await writeAtomic(file, JSON.stringify(bridgeMcpConfig(reach)), { mode: 0o600 });
    await this.context.workspaceState.update(BRIDGE_PORT, port);
    await this.context.secrets.store(BRIDGE_SECRET_KEY, reach.token);
    const configFile = projectConfigFile(root);
    const prompt = terminalPrompt({ workspace: root, tasksDir: this.engine.layout.tasks, config: r.config, configFile: (await exists(configFile)) ? configFile : null, tasks: await ops.tasks().catch(() => []) });
    const agents = terminalAgents(r.config, await this.mcpServerNames());
    const inside = (dir: string): boolean => !path.relative(root, dir).startsWith('..') && !path.isAbsolute(path.relative(root, dir));
    const addDirs = Object.values(r.config.repos).map((x) => path.resolve(root, x.path)).filter((dir) => !inside(dir));
    await this.terminals.open({
      kind: 'claude',
      title: 'Claude · Claudestrator',
      command: this.claudeCommand(),
      args: (settings) => terminalArgs({ prompt, agents, mcpConfig: file, addDirs, settings }),
      cwd: root,
      env: this.terminalEnv(),
      icon: 'sparkle',
    });
  }

  /** What a Claude Code terminal gets: the PATH the agents get, under the agents' account. */
  terminalEnv(dir: string | null | undefined = this.accountChoice().dir): Record<string, string | null> {
    return { PATH: getChildEnv().PATH ?? null, CLAUDE_CONFIG_DIR: dir || null };
  }

  agentEnv(): NodeJS.ProcessEnv {
    const dir = this.accountChoice().dir;
    const env = { ...getChildEnv() };
    if (dir) env.CLAUDE_CONFIG_DIR = dir;
    else delete env.CLAUDE_CONFIG_DIR;
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.CLAUDECODE;
    return env;
  }

  claudeCommand(): string {
    return (this.health && this.health.claude && this.health.claude.path) || expand(settings().get<string>('claudePath') || '') || 'claude';
  }

  // ---------- MCP ----------

  /**
   * Starts a health check unless one runs. Resolves once the configured list is in (it shows at once); the states
   * arrive after a few seconds. Never rejects: a failed check is its `error`.
   */
  async refreshMcp(): Promise<void> {
    if (!this.root || this.mcp.checking) return;
    const workspace = this.root;
    // Exactly the CLAUDE_CONFIG_DIR the CLI gets (none means ~/.claude.json), so the list matches `claude mcp list`.
    const configDir = this.agentEnv().CLAUDE_CONFIG_DIR;
    this.mcp = { ...this.mcp, checking: true };
    const servers = this.mcp.servers.length ? this.mcp.servers : await mcp.configuredMcpServers(workspace, configDir).catch(() => []);
    this.mcp = { ...this.mcp, servers };
    this.fire();
    void this.checkMcp({ workspace, configDir, servers });
  }

  private async checkMcp({ workspace, configDir, servers }: { workspace: string; configDir: string | undefined; servers: mcp.McpServer[] }): Promise<void> {
    try {
      const r = await mcp.checkMcpServers({ command: this.claudeCommand(), workspace, configDir, env: this.agentEnv() });
      this.mcp = { ...r, checking: false, error: r.error || null };
    } catch (e) {
      this.mcp = { servers, checking: false, checkedAt: new Date().toISOString(), error: (e as Error).message };
    }
    this.fire();
  }

  /** Every MCP server Claude Code may load for the account: the ones the last check listed, and the ones its config files name. */
  async mcpServerNames(): Promise<string[]> {
    const configured = this.root ? await mcp.configuredMcpServers(this.root, this.agentEnv().CLAUDE_CONFIG_DIR).catch(() => []) : [];
    return [...new Set([...this.mcp.servers, ...configured].map((x) => x.name))];
  }

  /**
   * A connected (or, before the first check, configured) MCP server the intake can read a tracker's ticket with:
   * Atlassian's for Jira and Confluence, Linear's for Linear.
   */
  async mcpIntakeServer(tracker: 'atlassian' | 'linear' = 'atlassian') {
    const names = tracker === 'linear' ? /linear/i : /atlassian|jira|confluence/i;
    const fits = (x: mcp.McpServer): boolean => names.test(`${x.name} ${x.target || ''}`) && !x.missing && !x.disabled;
    const list = this.mcp.servers.length ? this.mcp.servers : this.root ? await mcp.configuredMcpServers(this.root, this.agentEnv().CLAUDE_CONFIG_DIR) : [];
    const hit = list.find((x) => fits(x) && x.state === 'connected') || (!this.mcp.checkedAt && list.find(fits));
    if (!hit) return null;
    return { server: hit.name, site: tracker === 'atlassian' ? settings().get<string>('atlassian.site') || undefined : undefined };
  }

  mcpState() {
    return {
      ...this.mcp,
      servers: this.mcp.servers.map((s) => ({ ...s, canLogin: mcp.canLogin(s), login: this.mcpLogins.has(s.name) ? { since: this.mcpLogins.get(s.name)!.since } : null })),
    };
  }

  /**
   * `claude mcp login <name>` in an integrated terminal: it needs a real terminal (it may ask you to paste the
   * redirect URL), and you see what it does. When it exits or you close it, the list is checked again.
   */
  mcpLogin(name: string): void {
    if (!mcp.isMcpName(name)) throw new Error('not an MCP server name');
    const open = this.mcpLogins.get(name);
    if (open) {
      open.terminal.show();
      return;
    }
    const dir = this.accountChoice().dir;
    const terminal = vscode.window.createTerminal({
      name: `MCP sign-in · ${name}`,
      shellPath: this.claudeCommand(),
      shellArgs: ['mcp', 'login', name],
      cwd: this.root as string,
      env: { PATH: getChildEnv().PATH, CLAUDE_CONFIG_DIR: dir || null },
      iconPath: new vscode.ThemeIcon('key'),
    });
    terminal.show();
    const entry: McpLogin = { since: Date.now(), terminal, lines: [] };
    this.mcpLogins.set(name, entry);
    this.fire();
    this.untilEnded(terminal, (code) => {
      if (this.mcpLogins.get(name) !== entry) return;
      this.mcpLogins.delete(name);
      const message = code === 0 ? `${name}: signed in` : code === undefined ? `${name}: sign-in terminal closed; checking the server again` : `${name}: sign-in did not finish (exit ${code}); see the terminal`;
      this._onEngine.fire({ name: 'mcpLogin', data: { server: name, ok: code === 0, kind: code === 0 ? 'ok' : code === undefined ? 'info' : 'error', message } });
      void this.refreshMcp();
    });
  }

  mcpShowLogin(name: string): void {
    const entry = this.mcpLogins.get(name);
    if (entry) entry.terminal.show();
  }

  mcpCancelLogin(name: string): void {
    const entry = this.mcpLogins.get(name);
    if (entry) entry.terminal.dispose();
  }

  async mcpDetails(name: string): Promise<string> {
    if (!mcp.isMcpName(name)) throw new Error('not an MCP server name');
    const r = await exec(this.claudeCommand(), ['mcp', 'get', name], { cwd: this.root as string, timeoutMs: 60000, env: this.agentEnv() });
    return mcp.redactMcpDetails((r.stdout || r.stderr).trim());
  }

  atlassianAuth() {
    const s = settings();
    const site = s.get<string>('atlassian.site') || process.env.ATLASSIAN_SITE;
    const email = s.get<string>('atlassian.email') || process.env.ATLASSIAN_EMAIL;
    const token = this.token || process.env.ATLASSIAN_API_TOKEN;
    return site && email && token ? { site, email, token } : null;
  }

  atlassian() {
    const auth = this.atlassianAuth();
    return auth ? new AtlassianClient(auth) : null;
  }

  async saveAtlassian({ site, email, token }: { site?: string; email?: string; token?: string | undefined }): Promise<void> {
    const s = settings();
    await s.update('atlassian.site', site || '', vscode.ConfigurationTarget.Global);
    await s.update('atlassian.email', email || '', vscode.ConfigurationTarget.Global);
    if (token !== undefined) {
      if (token) await this.context.secrets.store(SECRET_KEY, token);
      else await this.context.secrets.delete(SECRET_KEY);
      this.token = token || undefined;
      this.background?.pushSettings();
    }
  }

  /** Bitbucket Cloud's credentials: its email (else the Atlassian one) and the API token; null until both are there. */
  bitbucketAuth() {
    const s = settings();
    const email = s.get<string>('bitbucket.email') || process.env.BITBUCKET_EMAIL || s.get<string>('atlassian.email') || process.env.ATLASSIAN_EMAIL;
    const token = this.bitbucketToken || process.env.BITBUCKET_API_TOKEN;
    return email && token ? { email, token } : null;
  }

  bitbucket() {
    const auth = this.bitbucketAuth();
    return auth ? new BitbucketClient(auth) : null;
  }

  async saveBitbucket({ email, token }: { email?: string; token?: string | undefined }): Promise<void> {
    await settings().update('bitbucket.email', email || '', vscode.ConfigurationTarget.Global);
    if (token !== undefined) {
      if (token) await this.context.secrets.store(BITBUCKET_SECRET_KEY, token);
      else await this.context.secrets.delete(BITBUCKET_SECRET_KEY);
      this.bitbucketToken = token || undefined;
      this.background?.pushSettings();
    }
  }

  /** The resolved config, or `{ ok: false, errors }`; never throws. */
  async config(): Promise<ConfigResult> {
    if (!this.root) return { ok: false, errors: [{ message: 'Open a folder first' }], warnings: [] };
    return loadConfig({ workspace: this.root });
  }

  async hasProjectConfig(): Promise<boolean> {
    if (!this.root) return false;
    return exists(projectConfigFile(this.root));
  }

  /** Every task as a list entry, guarded against a task folder vanishing mid-read. */
  /** The current engine and those replaced while their tasks ran: an agent of any of them may ask you something. */
  engines(): Engine[] {
    return [...(this.engine ? [this.engine] : []), ...this.retired];
  }

  /** The engine a task runs in: a replaced one while its agent still works, else the current one. */
  engineOf(taskId: string): Engine | null {
    return this.retired.find((e) => e.running.has(taskId)) ?? this.engine;
  }

  /**
   * Answers a permission question of any engine's agent. True once the engine that asked has the answer (the background
   * engine confirms it); false when none waits for it any more; an error when the background engine cannot be reached
   * or does not answer in time, and the question stays listed for another try.
   */
  async permissionReply({ requestId, allow, message }: PermissionReplyArgs): Promise<boolean> {
    if (this.engines().some((e) => e.permissionReply({ requestId, allow, message }))) return true;
    if (!this.background || !this.remotePermissions.has(requestId)) return false;
    let applied: boolean;
    try {
      applied = await this.background.call({ method: 'permissionReply', params: { requestId, allow, ...(message !== undefined && { message }) }, opts: { timeoutMs: PERMISSION_REPLY_MS } });
    } catch (e) {
      const why = (e as Error).message;
      this._onEngine.fire({ name: 'log', data: { level: 'warn', message: `[background] your answer did not reach the engine: ${why}` } });
      throw new Error(`Your answer did not reach the background engine: ${why}`);
    }
    // The engine has answered, yes or no: it no longer waits, and its other windows are told so.
    if (this.remotePermissions.delete(requestId)) {
      this._onEngine.fire({ name: 'permissionDone', data: requestId });
      this.fire();
    }
    return applied;
  }

  pendingPermissions(): PermissionRequest[] {
    return [...this.engines().flatMap((e) => e.pendingPermissions()), ...this.remotePermissions.values()];
  }

  /**
   * Stops every running agent, also those of an engine that was replaced; their tasks resume from the same step.
   * `reason` is what their log says stopped them.
   */
  async stopAll(reason?: string): Promise<void> {
    await Promise.all([...(this.engine ? [this.engine] : []), ...this.retired].map((e) => e.stopAll(undefined, reason)));
  }

  /**
   * Before the host exits: the agents stopped cleanly (their tasks resume from the same step), and the phone's tunnel
   * and bot ended, so no program of this window outlives it.
   */
  async shutdown(reason: string): Promise<void> {
    await Promise.all([this.stopAll(reason), this.telegram?.shutdown()]);
  }

  async list(): Promise<TaskEntry[]> {
    if (!this.engine) return [];
    try {
      return await this.engine.svc.list();
    } catch {
      return [];
    }
  }

  dispose(): void {
    clearTimeout(this.tunnelTimer);
    this.telegram?.dispose();
    if (this.background) this.background.dispose();
    this.keepAwake.dispose();
    if (this.bridge) this.bridge.dispose();
    if (this.configSub) this.configSub.dispose();
    this.disposeWatchers();
    for (const owner of [...this.#owned]) owner.dispose();
    clearTimeout(this.fireTimer ?? undefined);
    this.fireTimer = null;
    this.terminals.dispose();
    this.hooks.dispose();
    this._onDidChange.dispose();
    this._onDidChangeConfig.dispose();
    this._onEngine.dispose();
  }
}

export type { Account, ConfigResult, Health, StoredLimits };
export { Orchestrator, workspaceRoot, settings };
