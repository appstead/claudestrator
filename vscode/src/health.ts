// The machine the agents run on, as the window last found it: Claude Code, git and the forges' CLIs, what keeps the
// computer awake, and what "default" model and effort mean for the account.
import * as vscode from 'vscode';
import { spawn } from 'child_process';
import { probe, expand, which, type Probe } from '../../core/src/env';
import { setChildEnv, getChildEnv } from '../../core/src/git';
import { resolveDefaults, type Defaults } from '../../core/src/defaults';
import { findAwakeTool, awakeArgs, KeepAwake, type Held } from '../../core/src/awake';
import type { AwakeTool } from '../../core/src/wire';
import type { ConfigResult } from './orchestrator';
import { settings } from './settings';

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

interface HealthChecksArgs {
  root: () => string | null;
  config: () => Promise<ConfigResult>;
  /** The account folder the agents use (none: the default one). */
  account: () => string | null | undefined;
  env: () => NodeJS.ProcessEnv;
  /** Claude Code was found: what reads the account with it (its sign-ins, its MCP servers) starts. */
  found: () => void;
  changed: () => void;
  /** The account's default models and efforts were read again. */
  defaultsChanged: () => void;
  warn: (message: string) => void;
  /** Whether a task still runs: one that does not holds the computer awake no longer. */
  running: (taskId: string) => boolean;
  own: (stop: () => void) => vscode.Disposable;
  runAside: (work: Promise<unknown>, what: string) => void;
}

class HealthChecks {
  current: Health | null = null;
  /** What "default" model and effort are, per model the agents use; undefined until read. */
  defaults: Defaults | null | undefined;
  /** What keeps the computer awake here, once looked for (with the health checks). */
  awakeTool: AwakeTool | null = null;
  /** The tasks that keep the computer awake while they run. */
  readonly keepAwake: KeepAwake;
  readonly #args: HealthChecksArgs;
  #checking: Promise<Health> | null = null;
  #ready: Promise<Health> | undefined;
  #defaultsKey: string | undefined;
  #resolving: { key: string; run: Promise<Defaults | null | undefined> } | null = null;

  constructor(args: HealthChecksArgs) {
    this.#args = args;
    this.keepAwake = new KeepAwake({
      start: () => this.#holdAwake(),
      running: args.running,
      now: () => Date.now(),
      later: (fn, ms) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
    });
  }

  /**
   * Probes the CLI, git and gh again. A call while a probe runs gets that probe: a setting changed from the dashboard
   * asks once from the panel and once from the settings listener.
   */
  refresh(): Promise<Health> {
    if (this.#checking) return this.#checking;
    const run = this.#check().finally(() => {
      if (this.#checking === run) this.#checking = null;
    });
    this.#checking = run;
    this.#ready = run;
    return run;
  }

  async #check(): Promise<Health> {
    try {
      const health: Health = await probe({ claudePath: settings().get<string>('claudePath') as string });
      this.current = health;
      setChildEnv(health.env!);
      this.#args.runAside(this.refreshDefaults(true), 'Reading the models and defaults');
      this.#args.found();
      await this.checkAwake();
    } catch (e) {
      this.current = { error: (e as Error).message, claude: { ok: false, error: (e as Error).message }, git: {}, gh: {}, glab: {} };
    }
    this.#args.changed();
    return this.current;
  }

  /** The health checks, run the first time they are needed (a task, the dashboard, a command) and then kept. */
  async ensureReady(): Promise<void> {
    await (this.#ready ?? this.refresh());
  }

  /** The PATH a terminal has, as the probe found it. */
  path(): string | undefined {
    return (this.current && this.current.PATH) || getChildEnv().PATH;
  }

  claudeCommand(): string {
    return (this.current && this.current.claude && this.current.claude.path) || expand(settings().get<string>('claudePath') || '') || 'claude';
  }

  /** Looks for the tool that keeps the computer awake, on the PATH a terminal has. */
  async checkAwake(): Promise<AwakeTool> {
    const PATH = this.path();
    this.awakeTool = await findAwakeTool({ platform: process.platform, which: (cmd) => which(cmd, PATH) });
    this.#args.changed();
    return this.awakeTool;
  }

  /** Starts the tool, which ends with this process; null when there is none (a task's choice then holds nothing). */
  #holdAwake(): Held | null {
    const tool = this.awakeTool;
    if (!tool || !tool.name || !tool.path) return null;
    const child = spawn(tool.path, awakeArgs(tool.name, process.pid), { stdio: 'ignore' });
    child.on('error', (e) => this.#args.warn(`${tool.name} did not start, so the computer may sleep: ${e.message}`));
    return { kill: () => void child.kill(), onExit: (fn) => void child.once('exit', fn).once('error', fn) };
  }

  /**
   * Opens a terminal with the command that installs the tool (Linux), for you to run: it asks for your password. The
   * tool is looked for again when the terminal closes.
   */
  installAwake(): void {
    const command = this.awakeTool && this.awakeTool.install;
    if (!command) throw new Error('There is nothing to install here');
    this.#inTerminal({ name: 'Install systemd-inhibit', icon: 'coffee', command, closed: () => void this.checkAwake() });
  }

  /**
   * Opens a terminal where gh changes the account pull requests open under: a switch between the ones signed in, or a
   * sign-in while there are not two. The tools are checked again when the terminal closes.
   */
  ghAccount(): void {
    const command = this.current?.gh.several ? 'gh auth switch' : 'gh auth login';
    this.#inTerminal({ name: 'GitHub account', icon: 'github', command, closed: () => void this.refresh() });
  }

  /** Types a command into a terminal of its own, for you to answer what it asks; `closed` runs once you close it. */
  #inTerminal({ name, icon, command, closed }: { name: string; icon: string; command: string; closed: () => void }): void {
    const terminal = vscode.window.createTerminal({ name, iconPath: new vscode.ThemeIcon(icon) });
    terminal.show();
    terminal.sendText(command);
    const sub = vscode.window.onDidCloseTerminal((t) => {
      if (t !== terminal) return;
      owner.dispose();
      closed();
    });
    const owner = this.#args.own(() => sub.dispose());
  }

  /**
   * What "default" model and effort really are for this account and settings, per model the agents use.
   * Asked from the CLI (no model request); refreshed when the account, settings sources or agents' models change.
   */
  async refreshDefaults(force?: boolean): Promise<Defaults | null | undefined> {
    const root = this.#args.root();
    const health = this.current;
    if (!root || !health || !health.claude || !health.claude.ok) return this.defaults;
    const r = await this.#args.config();
    const aliases = ['inherit', ...(r.ok ? Object.values(r.config.agents).map((a) => a.model) : [])];
    const sources = settings().get<string[]>('settingSources') || null;
    const key = JSON.stringify([root, this.#args.account(), sources, [...new Set(aliases)].sort()]);
    if (!force && key === this.#defaultsKey) return this.defaults;
    if (this.#resolving && this.#resolving.key === key) return this.#resolving.run;
    this.#defaultsKey = key;
    const env = this.#args.env();
    const command = health.claude.path as string;
    const run = (async () => {
      const d = await resolveDefaults({ command, cwd: root, env, settingSources: sources, aliases });
      if (d && key === this.#defaultsKey) {
        this.defaults = d;
        this.#args.defaultsChanged();
        this.#args.changed();
      }
      return this.defaults;
    })().finally(() => {
      if (this.#resolving && this.#resolving.run === run) this.#resolving = null;
    });
    this.#resolving = { key, run };
    return run;
  }

  dispose(): void {
    this.keepAwake.dispose();
  }
}

export { HealthChecks };
export type { Health };
