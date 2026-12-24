// The extension's service: one engine per workspace root, the environment it runs in, and change events
// for the tree, the status bar and the dashboard.
import * as vscode from 'vscode';
import * as path from 'path';
import type { Engine } from '../../core/src/engine';
import { exists } from '../../core/src/files';
import { sameWindows } from '../../core/src/runner';
import { HookServer } from '../../core/src/hookserver';
import { TerminalSessions } from './terminals';
import type { MachineEdit, Machines } from '../../core/src/machines';
import { openMachines, type OpenMachines } from '../../core/src/machines-open';
import { OfferTaker } from './offers';
import { Credentials } from './credentials';
import { McpService } from './mcp-service';
import { HealthChecks } from './health';
import { Accounts } from './accounts';
import { ClaudeTerminals } from './claude-terminals';
import { TelegramHost } from './telegram-host';
import { BackgroundLink } from './background-link';
import { createEngine, watchWorkspace } from './workspace-engine';
import { settings } from './settings';
import { expand } from '../../core/src/env';
import { projectConfigFile, loadConfig, type ResolveResult } from '../../core/src/config';
import * as view from '../../core/src/view';
import type { TaskEntry } from '../../core/src/view';
import type { Diagnostic } from '../../core/src/types';
import type { Account, AgentMessage, EngineEvent, StoredLimits, PermissionRequest } from '../../core/src/wire';
import { resolveLayout, type StateLayout } from '../../core/src/state';

/** How long one reading of the tasks serves the task list, the dashboard and the quick pick that refresh together. */
const CARDS_MS = 1000;

/** The port this window's terminals post their hooks to (workspaceState): listened on again after a reload. */
const TERMINAL_PORT = 'claudestrator.terminalHookPort';

type ConfigResult = Extract<ResolveResult, { ok: true }> | { ok: false; errors: { message: string }[]; warnings: Diagnostic[] };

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
  engine: Engine | null;
  /** Engines replaced while their tasks ran (the workspace folder changed): kept until those end, so closing the window stops them too. */
  retired: Engine[] = [];
  root: string | null;
  readonly health: HealthChecks;
  readonly accounts: Accounts;
  readonly claudeTerminals: ClaudeTerminals;
  readonly credentials: Credentials;
  /** The Telegram bot this window runs for its token, and the phone's dashboard. */
  readonly telegram: TelegramHost;
  watchers: vscode.Disposable[];
  _onDidChange: vscode.EventEmitter<void>;
  onDidChange: vscode.Event<void>;
  _onDidChangeConfig: vscode.EventEmitter<void>;
  onDidChangeConfig: vscode.Event<void>;
  _onEngine: vscode.EventEmitter<EngineEvent>;
  onEngine: vscode.Event<EngineEvent>;
  readonly mcp: McpService;
  /** The background engine this window hands its tasks to (`claudestrator.background`), and the questions its agents wait on. */
  readonly background: BackgroundLink;
  /** Your other machines (~/.claudestrator/machines.yaml), reached over ssh from the first dashboard on (reachMachines). */
  #reached: OpenMachines | null = null;
  /** The listener of the editor's settings (watchSettings). */
  configSub: vscode.Disposable | undefined;
  /** The refresh waiting to fire (fire): a burst of changes makes one. */
  fireTimer: NodeJS.Timeout | null | undefined;
  /** What waits on a terminal: ended with the orchestrator, not left polling past it. */
  #owned = new Set<vscode.Disposable>();
  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.hooks = new HookServer();
    this.terminals = new TerminalSessions(this.hooks, { get: () => context.workspaceState.get(TERMINAL_PORT), set: (port) => context.workspaceState.update(TERMINAL_PORT, port) });
    this.terminals.onDidChange(() => this.fire());
    this.health = new HealthChecks({
      root: () => this.root,
      config: () => this.config(),
      account: () => this.accounts.choice().dir,
      env: () => this.accounts.agentEnv(),
      found: () => {
        this.runAside(this.accounts.refreshAuth(), 'Reading the Claude accounts');
        if (!this.mcp.state.checkedAt) void this.mcp.refresh();
      },
      changed: () => this.fire(),
      defaultsChanged: () => this._onDidChangeConfig.fire(),
      warn: (message) => this._onEngine.fire({ name: 'log', data: { level: 'warn', message } }),
      running: (taskId) => this.engines().some((e) => e.isRunning(taskId)),
      own: (stop) => this.own(stop),
      runAside: (work, what) => this.runAside(work, what),
    });
    this.accounts = new Accounts({
      globalState: context.globalState,
      health: this.health,
      changed: () => this.fire(),
      switched: () => {
        this.mcp.forget();
        this.runAside(this.health.refreshDefaults(true), 'Reading the models and defaults');
        void this.mcp.refresh();
      },
      emit: (e) => this._onEngine.fire(e),
      untilEnded: (terminal, ended) => this.untilEnded(terminal, ended),
      runAside: (work, what) => this.runAside(work, what),
    });
    this.engine = null;
    this.root = null;
    this.background = new BackgroundLink({ context, root: () => this.root, changed: () => this.fire(), emit: (e) => this._onEngine.fire(e) });
    this.credentials = new Credentials({ secrets: context.secrets, changed: () => this.background.pushSettings() });
    this.telegram = new TelegramHost({
      secrets: context.secrets,
      root: () => this.root,
      engine: () => this.engine,
      health: this.health,
      permissionReply: (args) => this.permissionReply(args),
      phone: async () => {
        // Loaded here: the phone's page session is the panel's, which needs this module loaded first.
        if (!(await exists(path.join(context.extensionPath, 'dist', 'page', 'telegram.js')))) return null;
        const phone = await import('./remote-page');
        return { page: phone.phoneOpener(this), files: phone.phoneFiles(this) };
      },
      log: (level, message) => this._onEngine.fire({ name: 'log', data: { level, message } }),
      changed: () => this.background.pushSettings(),
    });
    this.watchers = [];
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChange = this._onDidChange.event;
    this._onDidChangeConfig = new vscode.EventEmitter();
    this.onDidChangeConfig = this._onDidChangeConfig.event;
    this._onEngine = new vscode.EventEmitter();
    /** Engine events, re-emitted with their name: `{ name, data }`. */
    this.onEngine = this._onEngine.event;
    // What needs you goes to your phone too, from whichever process polls the bot.
    this.onEngine((e) => this.telegram.onEvent(e));
    this.mcp = new McpService({
      dir: () => this.mcpDir(),
      root: () => this.root,
      account: () => this.accounts.choice().dir,
      command: () => this.health.claudeCommand(),
      env: () => this.accounts.agentEnv(),
      changed: () => this.fire(),
      emit: (e) => this._onEngine.fire(e),
      untilEnded: (terminal, ended) => this.untilEnded(terminal, ended),
    });
    this.claudeTerminals = new ClaudeTerminals({
      sessions: this.terminals,
      workspaceState: context.workspaceState,
      secrets: context.secrets,
      storage: () => context.globalStorageUri.fsPath,
      mcpDir: () => this.mcpDir(),
      engine: () => this.engine,
      root: () => this.root,
      config: () => this.config(),
      health: this.health,
      accounts: this.accounts,
      mcp: this.mcp,
    });
  }

  /**
   * What a changed setting does, in every host: each tells this of its editor's settings. ctx-man switches the account
   * by writing settings; it is followed unless an account is chosen here.
   */
  watchSettings(): void {
    this.accounts.remember();
    this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudestrator.workspaceFolder')) void this.rebuild();
      if (e.affectsConfiguration('claudestrator.claudePath')) this.runAside(this.health.refresh(), 'Finding Claude Code');
      else if (e.affectsConfiguration('claudestrator.settingSources')) this.runAside(this.health.refreshDefaults(true), 'Reading the models and defaults');
      if (e.affectsConfiguration('claudestrator.background')) this.background.attach(this.engine);
      // The tunnel's settings are the phone's; the rest the background engine runs with.
      if (!this.telegram.settingChanged(e)) this.background.settingChanged(e);
      if (!['claudestrator.claudeConfigDir', 'terminal.integrated.env', 'claudeCode.environmentVariables'].some((k) => e.affectsConfiguration(k))) return;
      this.accounts.follow();
    });
  }

  async init(): Promise<void> {
    this.watchSettings();
    // The guard's server starts with the first agent (Engine.guardListening), not with VS Code: unless the terminals
    // this window opened before a reload still post to it.
    // Before anything else listens: a port the system picks must not take the one they post to.
    await this.terminals.resume().catch(() => undefined);
    await this.claudeTerminals.resume().catch(() => undefined);
    await this.reloadSecrets();
    // No processes at activation: the health checks (and the model, sign-in and MCP checks after them) start the
    // first time something needs them, see ensureReady.
    await this.rebuild();
  }

  /** Reads the Atlassian, Bitbucket and Telegram tokens from the secret storage again (the background engine's changed). */
  async reloadSecrets(): Promise<void> {
    await this.credentials.reload();
    await this.telegram.reload();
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

  /** Rebuilds run one after another, each with the workspace as it is when its turn comes. */
  rebuilding: Promise<void> = Promise.resolve();

  /** (Re)creates the engine for the current workspace root. Running tasks of the old one keep going. */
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
    if (root !== this.root) this.telegram.workspaceChanged();
    this.root = root;
    this.disposeWatchers();
    if (this.engine && this.engine.running.size) this.retired.push(this.engine);
    if (!root || !layout) {
      this.engine = null;
      this.fire();
      return;
    }
    this.engine = createEngine({
      root,
      layout,
      hooks: this.hooks,
      globalState: this.context.globalState,
      health: this.health,
      accounts: this.accounts,
      mcp: this.mcp,
      credentials: this.credentials,
      secretFiles: () => this.secretFiles(),
      onSeen: () => this.fire(),
    });
    const engine = this.engine;
    for (const name of ['changed', 'output', 'live', 'log', 'checkpoint', 'finished', 'permission', 'permissionDone', 'limits']) {
      engine.on(name, (data: object) => {
        if (name === 'changed' && engine !== this.engine && !engine.running.size) this.retired = this.retired.filter((e) => e !== engine);
        // The engine is a plain EventEmitter; what it emits under each name is EngineEvent's.
        this._onEngine.fire({ name, data } as EngineEvent);
        // The same windows again (each agent session reports them) change nothing: no write, no reload of the page.
        if (name === 'limits') {
          const key = this.accounts.limitsKey();
          const before = this.context.globalState.get<StoredLimits>(key);
          if (before && before.source === 'agents' && sameWindows(before, data as StoredLimits)) return;
          void this.context.globalState.update(key, { ...data, source: 'agents' });
        }
        // What an agent is doing now goes to the page and the tree as it is (`live`); reading every task again is for
        // what changes them.
        if (['changed', 'permission', 'permissionDone', 'limits'].includes(name)) this.fire();
        // A task that starts or stops running holds the computer awake or lets it go; a finished one is done with it.
        if (name === 'finished') this.health.keepAwake.drop((data as { taskId: string }).taskId);
        else if (name === 'changed') this.health.keepAwake.sync();
      });
    }
    // A write found its task's folder gone: deleted, or moved by a Move the watcher did not see. This window looks again.
    engine.on('gone', () => {
      if (engine === this.engine) this.runAside(this.rebuild(), 'Finding where the tasks are');
    });
    this.watch(root, engine.layout);
    this.background.attach(engine);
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

  /** Lets work run on its own: one that fails says so in the log rather than as a rejection nobody hears. */
  runAside(work: Promise<unknown>, what: string): void {
    work.catch((e: Error) => this._onEngine.fire({ name: 'log', data: { level: 'warn', message: `${what} failed: ${e.message}` } }));
  }

  /** A message for a task's agent: here, or in the background engine that runs it. */
  async sendMessage(taskId: string, message: AgentMessage): Promise<void> {
    const here = this.engines().find((e) => e.running.has(taskId));
    if (here || !this.background.client) return (here ?? this.engine!).sendMessage(taskId, message);
    await this.background.send(taskId, message);
  }

  /** Keeps the computer awake while the task runs (null: none), here and in the background engine. */
  setAwake(taskId: string, awake: { minutes: number | null } | null): void {
    if (awake) this.health.keepAwake.want(taskId, awake.minutes);
    else this.health.keepAwake.drop(taskId);
    this.background.awake(taskId, awake ? awake.minutes : 0);
  }

  /** Watches what other processes change: the tasks' logs and folders, the project's config and your own. */
  watch(root: string, layout: StateLayout): void {
    this.watchers.push(
      watchWorkspace({
        root,
        layout,
        engine: () => this.engine,
        changed: () => this.fire(),
        configChanged: () => {
          this._onDidChangeConfig.fire();
          this.runAside(this.health.refreshDefaults(), 'Reading the models and defaults');
          if (this.engine) this.runAside(this.askConfigApproval(this.engine), 'Checking the project config');
        },
        moved: () => this.runAside(this.rebuild(), 'Finding where the tasks are'),
      })
    );
  }

  disposeWatchers(): void {
    this.watchers.forEach((w) => w.dispose());
    this.watchers = [];
  }

  get machines(): Machines | null {
    return this.#reached?.machines ?? null;
  }

  /** The tasks your other machines offer back to this one, taken in as they are listed; and Bring here. */
  readonly offers = new OfferTaker({
    machines: () => this.machines,
    engine: () => this.engine,
    claude: () => this.health.current?.claude.ok ?? false,
    log: (level, message) => this._onEngine.fire({ name: 'log', data: { level, message } }),
  });

  /** Reaches your other machines, once: a window whose dashboard was never opened holds no ssh link. */
  reachMachines(): void {
    if (this.#reached) return;
    const changed = (): void => {
      this.fire();
      this.offers.scan();
    };
    this.#reached = openMachines({ onChange: changed, log: (level, message) => this._onEngine.fire({ name: 'log', data: { level, message } }) });
    this.runAside(this.#reached.reload(), 'Reading machines.yaml');
  }

  /** Adds a machine to machines.yaml, changes the one of this name, or takes it off the list (null). */
  async saveMachine(name: string, machine: MachineEdit | null): Promise<void> {
    if (!this.#reached) throw new Error('This app reaches no other machine');
    await this.#reached.save(name, machine);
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

  /** The MCP configs this window writes, with the other windows': one folder, which no agent reads. */
  mcpDir(): string {
    return path.join(this.context.globalStorageUri.fsPath, 'mcp');
  }

  /** Files no agent reads: the account's MCP servers carry tokens, and an agent with the bridge's could start tasks of its own. */
  secretFiles(): string[] {
    return [this.mcpDir()];
  }

  // ---------- MCP ----------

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
    return this.background.reply({ requestId, allow, message });
  }

  pendingPermissions(): PermissionRequest[] {
    return [...this.engines().flatMap((e) => e.pendingPermissions()), ...this.background.questions()];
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
    await Promise.all([this.stopAll(reason), this.telegram.shutdown()]);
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
    // The ssh links end with the window; the tasks of the other machines go on there.
    this.#reached?.dispose();
    this.telegram.dispose();
    this.background.dispose();
    this.health.dispose();
    this.claudeTerminals.dispose();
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

export type { Account, ConfigResult, StoredLimits };
export { Orchestrator, workspaceRoot };
