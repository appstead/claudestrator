// The Claude Code accounts on this machine and the one the agents use: which it is and why, its sign-in and limits,
// and the environment Claude Code runs in under it.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { exists } from '../../core/src/files';
import { exec, getChildEnv } from '../../core/src/git';
import { accountLabel, claudeAccounts, expand, statuslineSnapshot, type StatuslineSnapshot } from '../../core/src/env';
import type { Account, AccountEntry, EngineEvent, LimitWindow, StoredLimits } from '../../core/src/wire';
import type { Health } from './health';
import { settings, userSetting } from './settings';

/** Which account the agents use and why: from settings and the environment, without reading a file. */
type AccountChoice = Pick<Account, 'dir' | 'shownDir' | 'label' | 'source' | 'sourceText'>;

/** The accounts' folders you removed (signed out of): left off the lists, though they stay on disk (globalState). */
const HIDDEN_ACCOUNTS = 'claudestrator.hiddenAccounts';

interface AuthInfo {
  loggedIn: boolean;
  email?: string;
  plan?: string;
}

/** What of the machine checks the accounts read: whether Claude Code was found, and how to run it. */
interface ClaudeFound {
  readonly current: Health | null;
  claudeCommand(): string;
  ensureReady(): Promise<void>;
}

interface AccountsArgs {
  globalState: vscode.Memento;
  health: ClaudeFound;
  changed: () => void;
  /** The agents' account is another now: what is read under it (MCP servers, default models) is read again. */
  switched: () => void;
  emit: (e: EngineEvent) => void;
  untilEnded: (terminal: vscode.Terminal, ended: (code: number | undefined) => void) => void;
  runAside: (work: Promise<unknown>, what: string) => void;
}

/** An environment for `claude` under an account folder: the default one is the one without CLAUDE_CONFIG_DIR (~/.claude.json). */
function envFor(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...getChildEnv() };
  delete env.ELECTRON_RUN_AS_NODE;
  if (dir === path.join(os.homedir(), '.claude')) delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

class Accounts {
  /** Claude Code sign-in per account folder: `{ loggedIn, email, plan }`, from `claude auth status`. */
  readonly auth = new Map<string, AuthInfo>();
  readonly #args: AccountsArgs;
  #loginTerminal: vscode.Terminal | null = null;
  /** The account folder the settings named when last looked at. */
  #last: string | null | undefined;

  constructor(args: AccountsArgs) {
    this.#args = args;
  }

  /**
   * The Claude Code account (config folder) the agents, MCP checks and limits use, and where that choice comes from:
   * this extension's setting, then the account ctx-man made active for VS Code terminals or the Claude Code
   * extension, then VS Code's own environment, else the default (~/.claude with ~/.claude.json).
   */
  choice(): AccountChoice {
    const platform = ({ darwin: 'osx', win32: 'windows' } as Record<string, string>)[process.platform] || 'linux';
    // Only your user settings: a repo's .vscode/settings.json must not pick the folder whose settings.json hooks agents run.
    const fromExtension = (userSetting<{ name?: string; value?: string }[]>('claudeCode.environmentVariables') || []).find((e) => e && e.name === 'CLAUDE_CONFIG_DIR');
    const candidates: [string, string | undefined, string][] = [
      ['setting', settings().get<string>('claudeConfigDir'), 'chosen here'],
      ['terminals', (userSetting<Record<string, string>>(`terminal.integrated.env.${platform}`) || {}).CLAUDE_CONFIG_DIR, 'active for VS Code terminals (ctx-man)'],
      ['claude-code', fromExtension && fromExtension.value, 'set for the Claude Code extension'],
      ['environment', process.env.CLAUDE_CONFIG_DIR, 'VS Code was started with CLAUDE_CONFIG_DIR'],
    ];
    const hit = candidates.find(([, v]) => v);
    const dir = hit ? path.resolve(expand(hit[1]!)) : null;
    const shownDir = dir || path.join(os.homedir(), '.claude');
    return { dir, shownDir, label: accountLabel(shownDir), source: hit ? hit[0] : 'default', sourceText: hit ? hit[2] : 'no account chosen: the default ~/.claude' };
  }

  /** Notes the account the settings name now, for `follow` to tell a change from. */
  remember(): void {
    this.#last = this.choice().dir;
  }

  /** A setting that may name the account changed: another account is switched to. */
  follow(): void {
    const dir = this.choice().dir;
    if (dir === this.#last) return;
    this.#last = dir;
    this.#switched();
  }

  /** A new account means other MCP servers, limits and defaults. */
  #switched(): void {
    this.#args.switched();
    this.#args.runAside(this.refreshAuth(), 'Reading the Claude accounts');
    this.#args.changed();
  }

  /** The environment Claude Code runs in for the agents: login-shell PATH and their account. */
  agentEnv(): NodeJS.ProcessEnv {
    const dir = this.choice().dir;
    const env = { ...getChildEnv() };
    if (dir) env.CLAUDE_CONFIG_DIR = dir;
    else delete env.CLAUDE_CONFIG_DIR;
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.CLAUDECODE;
    return env;
  }

  /** What a Claude Code terminal gets: the PATH the agents get, under the agents' account. */
  terminalEnv(dir: string | null | undefined = this.choice().dir): Record<string, string | null> {
    return { PATH: getChildEnv().PATH ?? null, CLAUDE_CONFIG_DIR: dir || null };
  }

  /** Where the account's limits, as agents last reported them, are kept (globalState). */
  limitsKey(dir: string = this.choice().shownDir): string {
    return `claudestrator.limits:${dir}`;
  }

  /**
   * The account's 5-hour and weekly limits: whichever is newer of what agents last reported and the account's
   * newest status-line snapshot. A window whose reset time has passed is reported as fresh (0%).
   */
  async limits(dir: string = this.choice().shownDir): Promise<StoredLimits | null> {
    const stored = this.#args.globalState.get<StoredLimits>(this.limitsKey(dir));
    const snap: StatuslineSnapshot | null = await statuslineSnapshot(dir);
    const best = ([stored, snap].filter(Boolean) as StoredLimits[]).sort((a, b) => (b.at || 0) - (a.at || 0))[0];
    if (!best) return null;
    const now = Date.now() / 1000;
    const fresh = (w: LimitWindow | undefined): LimitWindow | undefined => (w && w.resetsAt && w.resetsAt < now ? { pct: 0, resetsAt: undefined, reset: true } : w);
    return { ...best, fiveHour: fresh(best.fiveHour), sevenDay: fresh(best.sevenDay) };
  }

  /** The account with its email (from its config files) and what `claude auth status` said about it. */
  async current(): Promise<Account> {
    const choice = this.choice();
    const email = (await claudeAccounts()).find((a) => a.dir === choice.shownDir)?.email;
    const auth = this.auth.get(choice.shownDir);
    return { ...(auth && { loggedIn: auth.loggedIn, ...(auth.plan && { plan: auth.plan }) }), ...choice, ...(email && { email }) };
  }

  /** Every Claude Code account on this machine, without the ones hidden in ctx-man. */
  async list(): Promise<AccountEntry[]> {
    const hidden = vscode.workspace.getConfiguration('ctxMan').get<string[]>('hiddenAccounts') || [];
    const removed = this.removed();
    const current = this.choice().shownDir;
    return (await claudeAccounts())
      .filter((a) => a.dir === current || (!removed.includes(a.dir) && !hidden.some((h) => h === a.label || path.resolve(expand(h)) === a.dir)))
      .map((a) => {
        const auth = this.auth.get(a.dir);
        return { ...a, current: a.dir === current, ...(auth && { loggedIn: auth.loggedIn, ...(auth.email && { email: auth.email }), ...(auth.plan && { plan: auth.plan }) }) };
      });
  }

  /** `claude auth status` for every account (local, no request to a model). */
  async refreshAuth(): Promise<void> {
    const health = this.#args.health.current;
    if (!health || !health.claude || !health.claude.ok) return;
    await Promise.all(
      (await claudeAccounts()).map(async (a) => {
        const r = await exec(this.#args.health.claudeCommand(), ['auth', 'status', '--json'], { cwd: os.homedir(), env: envFor(a.dir), timeoutMs: 20000 });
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
    this.#args.changed();
  }

  /**
   * `claude auth login` for the agents' account, in a terminal (it opens the browser and may ask for a code).
   * `then` hears whether it ended signed in.
   */
  login(then?: (ok: boolean) => unknown): void {
    if (this.#loginTerminal && !this.#loginTerminal.exitStatus) return this.#loginTerminal.show();
    const { dir, label } = this.choice();
    const terminal = vscode.window.createTerminal({ name: `Claude sign-in · ${label}`, shellPath: this.#args.health.claudeCommand(), shellArgs: ['auth', 'login'], cwd: os.homedir(), env: { PATH: getChildEnv().PATH, CLAUDE_CONFIG_DIR: dir || null }, iconPath: new vscode.ThemeIcon('account') });
    terminal.show();
    this.#loginTerminal = terminal;
    this.#args.untilEnded(terminal, () => {
      this.#loginTerminal = null;
      this.#args.runAside(
        this.refreshAuth().then(async () => {
          const account = await this.current();
          const ok = account.loggedIn === true;
          this.#args.emit({ name: 'mcpLogin', data: { ok, kind: ok ? 'ok' : 'info', message: ok ? `Signed in to Claude as ${account.email || account.label}` : 'The Claude sign-in did not finish' } });
          if (ok) this.#switched();
          if (then) await then(ok);
        }),
        'Checking the Claude sign-in'
      );
    });
  }

  /** Whether a Claude sign-in runs in a terminal now. */
  get signingIn(): boolean {
    return Boolean(this.#loginTerminal && !this.#loginTerminal.exitStatus);
  }

  /** Ends the sign-in running now: its terminal closes, and the account is checked again. */
  cancelLogin(): void {
    this.#loginTerminal?.dispose();
  }

  /** The folders of accounts removed here. */
  removed(): string[] {
    const stored: unknown = this.#args.globalState.get(HIDDEN_ACCOUNTS);
    return Array.isArray(stored) ? stored.filter((d): d is string => typeof d === 'string') : [];
  }

  /**
   * Signs out of an account in each of its folders (`claude auth logout`) and leaves those folders off the lists; they
   * stay on disk, with their sessions and settings. Agents that ran under it move to another signed-in account.
   */
  async remove(dirs: string[]): Promise<void> {
    const listed = await this.list();
    const gone = dirs.filter((d) => listed.some((a) => a.dir === d));
    if (!gone.length) throw new Error('No such Claude Code account here');
    await this.#args.health.ensureReady();
    for (const dir of gone) {
      const r = await exec(this.#args.health.claudeCommand(), ['auth', 'logout'], { cwd: os.homedir(), env: envFor(dir), timeoutMs: 20000 });
      if (r.code !== 0) throw new Error(`Could not sign out in ${dir}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
      this.auth.delete(dir);
    }
    await this.#args.globalState.update(HIDDEN_ACCOUNTS, [...new Set([...this.removed(), ...gone])]);
    if (gone.includes(this.choice().shownDir)) {
      const next = listed.find((a) => !gone.includes(a.dir) && a.loggedIn);
      await this.set(next ? next.dir : '');
    }
    this.#args.changed();
  }

  /**
   * A new account: the next free `~/.claude-<n>` (Claude Code's config folder for it), made the agents' account and
   * signed in to. A sign-in that does not finish puts the account back as it was, and the folder, still empty, goes.
   */
  async add(home: string = os.homedir()): Promise<string> {
    if (this.signingIn) throw new Error('A Claude sign-in is open already: finish it, or cancel it first');
    const taken = new Set((await claudeAccounts()).map((a) => a.dir));
    let dir = '';
    for (let n = 2; !dir; n++) {
      const candidate = path.join(home, `.claude-${n}`);
      if (!taken.has(candidate) && !(await exists(candidate))) dir = candidate;
    }
    const before = settings().get<string>('claudeConfigDir') || '';
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await this.set(dir);
    this.login(async (ok) => {
      if (ok) return;
      await this.set(before);
      await fs.promises.rmdir(dir).catch(() => undefined); // not empty: the sign-in wrote something, which stays
    });
    return dir;
  }

  /** The settings listener picks the change up (`follow`). */
  async set(dir?: string | null): Promise<void> {
    await settings().update('claudeConfigDir', dir || '', vscode.ConfigurationTarget.Global);
  }
}

export { Accounts };
export type { AccountChoice };
