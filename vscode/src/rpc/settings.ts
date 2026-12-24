// What the Settings and Integrations pages ask: the accounts, the MCP servers, the editor settings, the trackers'
// credentials and the Telegram bot.
import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { buttonColor, pageColors, pageTheme, themeColor } from '../../../core/src/colors';
import { soundLevel } from '../../../core/src/sounds';
import { expand } from '../../../core/src/env';
import { validateSetting } from '../../../core/src/protocol';
import { settings, settingOrigin } from '../settings';
import type { Engine } from '../../../core/src/engine';
import type { PhoneNews, RpcHandlers, SettingsData, StoredLimits } from '../../../core/src/wire';
import type { MachineEdit } from '../../../core/src/machines';
import { legacyState } from '../../../core/src/state-move';
import { type RpcContext, ACCOUNT_KEPT, ACCOUNT_ORDER, ACCOUNT_ALIASES, MCP_HIDDEN } from './context';

/** Where the project's tasks are, and what Move would take from `.orch`: also what turned up there since they moved. */
async function stateSummary(engine: Pick<Engine, 'workspace' | 'layout'> | null): Promise<SettingsData['state']> {
  if (!engine) return null;
  const { tasks, worktrees, snapshots } = await legacyState(engine.workspace);
  const legacy = tasks.length || worktrees.length || snapshots.length ? { tasks: tasks.length, worktrees: worktrees.length, snapshots: snapshots.length } : null;
  return { root: engine.layout.root, inOrch: engine.layout.legacy, legacy };
}

interface LaunchQuestionArgs {
  key: string;
  value: unknown;
  current: unknown;
}

/**
 * The question a setting's new value must be allowed with, if it changes what this machine runs or what an agent may
 * do: another Claude Code program, settings agents load that they did not (a repo's hooks, your plugins), agents no
 * longer asking before they act, the program and address the phone is reached through. Null: nothing to ask.
 */
function launchQuestion({ key, value, current }: LaunchQuestionArgs): { message: string; detail: string } | null {
  switch (key) {
    case 'claudePath':
      return typeof value === 'string' && value.trim() && value !== current ? { message: `Run ${value} as Claude Code?`, detail: 'Every agent starts this program, with your permissions.' } : null;
    case 'settingSources': {
      const before = Array.isArray(current) ? current : [];
      const added = (Array.isArray(value) ? value : []).filter((s) => !before.includes(s));
      return added.length ? { message: `Let agents load the ${added.join(' and ')} settings?`, detail: 'Hooks and MCP servers in those settings run as each agent starts, with your permissions.' } : null;
    }
    case 'askPermissions':
      return value === false && current !== false ? { message: 'Let agents edit files and run commands without asking you?', detail: 'Only the policy decides what they may do then.' } : null;
    case 'telegramTunnel':
    case 'telegramTunnelHost':
    case 'telegramTunnelUrl':
      return value !== current && value !== '' ? { message: `Reach your phone through ${String(value)}?`, detail: 'This machine starts the tunnel or connects to that server, and your phone opens the dashboard there.' } : null;
    default:
      return null;
  }
}

function settingsRpc(ctx: RpcContext) {
  const rpc = {

    async $checkAwake() {
      return ctx.orch.health.checkAwake();
    },

    async $installAwake() {
      ctx.orch.health.installAwake();
    },

    // ---------- MCP ----------

    async $accounts() {
      const stored: unknown = ctx.context.globalState.get(ACCOUNT_ORDER);
      const order = Array.isArray(stored) ? stored.filter((k): k is string => typeof k === 'string') : [];
      const accounts = await ctx.orch.accounts.list();
      const limits = await Promise.all(accounts.map(async ({ dir }): Promise<[string, StoredLimits | null]> => [dir, await ctx.orch.accounts.limits(dir)]));
      return {
        current: await ctx.orch.accounts.current(),
        accounts,
        signingIn: ctx.orch.accounts.signingIn,
        order,
        aliases: ctx.accountAliases(),
        limits: Object.fromEntries(limits.filter((l): l is [string, StoredLimits] => l[1] !== null)),
        kept: ctx.context.globalState.get(ACCOUNT_KEPT) === ctx.root,
      };
    },

    async $setAccountAlias({ key, alias }: { key: string; alias: string }) {
      const { [key]: _old, ...rest } = ctx.accountAliases();
      const name = alias.trim();
      await ctx.context.globalState.update(ACCOUNT_ALIASES, name ? { ...rest, [key]: name } : rest);
    },

    async $removeAccount({ dirs }: { dirs: string[] }) {
      const accounts = (await ctx.orch.accounts.list()).filter((a) => dirs.includes(a.dir));
      if (!accounts.length) throw new Error('No such Claude Code account here');
      const name = accounts.find((a) => a.email)?.email ?? accounts[0]!.label;
      const folders = accounts.map((a) => a.dir.replace(os.homedir(), '~')).join(', ');
      const ok = await vscode.window.showWarningMessage(`Sign out of ${name} and remove it?`, { modal: true, detail: `Claude Code signs out in ${folders}: that covers your own claude in a terminal there too. The folders stay on disk, with their sessions and settings. To use the account again, add it with +.` }, 'Sign Out and Remove');
      if (ok !== 'Sign Out and Remove') return { removed: false };
      await ctx.orch.accounts.remove(accounts.map((a) => a.dir));
      return { removed: true };
    },

    /** The start screen's tiles, as you arranged them: this machine's, kept with the extension's other state. */
    async $setAccountOrder({ order }: { order: string[] }) {
      await ctx.context.globalState.update(ACCOUNT_ORDER, order);
    },

    async $claudeLogin() {
      ctx.orch.accounts.login();
    },

    async $addAccount() {
      await ctx.orch.accounts.add();
    },

    async $cancelClaudeLogin() {
      ctx.orch.accounts.cancelLogin();
    },

    /**
     * Picks the agents' account. A config folder carries a settings.json whose hooks run as the agents start, so only a
     * folder this host found itself (the list the page shows) is taken, from whoever asks; none picks the default one.
     * `keep`: whether the start screen is passed by from now on, while this workspace is the one open.
     */
    async $setAccount({ dir, keep }: { dir?: string | null; keep?: boolean }) {
      if (dir && !(await ctx.orch.accounts.list()).some((a) => a.dir === dir)) throw new Error('That is not one of the Claude Code accounts found on this machine');
      await ctx.orch.accounts.set(dir);
      if (keep !== undefined) await ctx.context.globalState.update(ACCOUNT_KEPT, keep ? ctx.root : undefined);
      return ctx.orch.accounts.current();
    },

    async $mcp({ refresh }: { refresh?: boolean }) {
      const { checkedAt } = ctx.orch.mcp.state;
      const stale = !checkedAt || Date.now() - new Date(checkedAt).getTime() > 2 * 60000;
      if (refresh || stale) await ctx.orch.mcp.refresh();
      const health = await ctx.healthSummary();
      return { ...ctx.orch.mcp.view(), hidden: ctx.mcpHidden(), account: health.checking ? undefined : health.account };
    },

    async $setMcpHidden({ name, hidden }: { name: string; hidden: boolean }) {
      const rest = ctx.mcpHidden().filter((n) => n !== name);
      await ctx.context.globalState.update(MCP_HIDDEN, hidden ? [...rest, name] : rest);
    },

    async $mcpLogin({ name }: { name: string }) {
      ctx.orch.mcp.login(name);
    },

    async $mcpShowLogin({ name }: { name: string }) {
      ctx.orch.mcp.showLogin(name);
    },

    async $mcpCancelLogin({ name }: { name: string }) {
      ctx.orch.mcp.cancelLogin(name);
    },

    async $mcpDetails({ name }: { name: string }) {
      return ctx.orch.mcp.details(name);
    },

    // ---------- settings ----------

    async $settings(): Promise<SettingsData> {
      const s = settings();
      const credentials = ctx.orch.credentials;
      const auth = credentials.atlassianAuth();
      return {
        claudePath: s.get<string>('claudePath'),
        claudeConfigDir: s.get<string>('claudeConfigDir'),
        claudeConfigDirResolved: s.get('claudeConfigDir') ? path.resolve(expand(s.get<string>('claudeConfigDir')!)) : '',
        settingSources: s.get<string[]>('settingSources'),
        askPermissions: s.get<boolean>('askPermissions'),
        notifications: s.get<string>('notifications'),
        sound: soundLevel(s.get('sound')),
        colors: pageColors(s.get('colors')),
        themeColor: themeColor(s.get('themeColor')),
        buttonColor: buttonColor(s.get('buttonColor')),
        theme: pageTheme(s.get('theme')),
        workspaceFolder: s.get<string>('workspaceFolder'),
        workspaceFolderFrom: settingOrigin('workspaceFolder'),
        root: ctx.root,
        state: await stateSummary(ctx.orch.engine),
        accounts: await ctx.orch.accounts.list(),
        account: await ctx.orch.accounts.current(),
        atlassian: { site: s.get('atlassian.site') || '', email: s.get('atlassian.email') || '', hasToken: credentials.hasAtlassianToken, fromEnv: !credentials.hasAtlassianToken && Boolean(process.env.ATLASSIAN_API_TOKEN), connected: Boolean(auth), mcp: await ctx.orch.mcp.intakeServer() },
        bitbucket: { email: s.get('bitbucket.email') || '', hasToken: credentials.hasBitbucketToken, fromEnv: !credentials.hasBitbucketToken && Boolean(process.env.BITBUCKET_API_TOKEN), connected: Boolean(credentials.bitbucketAuth()) },
        telegram: await ctx.orch.telegram.settings(),
        health: await ctx.healthSummary(),
      };
    },

    /**
     * Writes one setting. What changes what this machine runs or lets an agent do waits for your yes in the editor's
     * own dialog (see `launchQuestion`); the account is picked only through `$setAccount`, and the workspace folder only
     * put back to the default here.
     */
    async $updateSetting({ key, value }: { key: string; value: unknown }) {
      const issues = validateSetting(key, value);
      if (issues.length) throw new Error(`invalid setting: ${issues.join('; ')}`);
      if (key === 'claudeConfigDir') throw new Error('Pick the account agents run under from the accounts this machine has');
      if (key === 'workspaceFolder' && value !== '') throw new Error('The workspace folder is picked in the editor, not from the page');
      const question = launchQuestion({ key, value, current: settings().get(key) });
      if (question) await ctx.confirmRun(question);
      await settings().update(key, value, vscode.ConfigurationTarget.Global);
      if (key === 'claudePath') await ctx.orch.health.refresh();
      else if (key === 'settingSources') ctx.orch.runAside(ctx.orch.health.refreshDefaults(true), 'Reading the models and defaults');
    },

    async $pickClaude() {
      const [uri] = (await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Use this Claude Code CLI' })) || [];
      if (!uri) return null;
      await rpc.$updateSetting({ key: 'claudePath', value: uri.fsPath });
      return uri.fsPath;
    },

    async $saveAtlassian({ site, email, token }: { site?: string; email?: string; token?: string }) {
      await ctx.orch.credentials.saveAtlassian({ site: (site || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, ''), email: (email || '').trim(), token });
    },

    async $testAtlassian() {
      const client = ctx.orch.credentials.atlassian();
      if (!client) throw new Error('Fill in the site, email and API token first');
      return client.myself();
    },

    async $saveBitbucket({ email, token }: { email?: string; token?: string }) {
      await ctx.orch.credentials.saveBitbucket({ email: (email || '').trim(), token });
    },

    async $testBitbucket() {
      const client = ctx.orch.credentials.bitbucket();
      if (!client) throw new Error('Fill in the email and API token first');
      return client.myself();
    },

    async $saveTelegram({ token }: { token: string }) {
      await ctx.orch.telegram.save(token);
    },

    async $telegramPair() {
      return ctx.orch.telegram.pair();
    },

    async $telegramUnpair() {
      await ctx.orch.telegram.unpair();
    },

    async $telegramNews({ news, on }: { news: PhoneNews; on: boolean }) {
      await ctx.orch.telegram.setNews(news, on);
    },

    async $telegramTest() {
      await ctx.orch.telegram.test();
    },

    async $ghAccount() {
      await ctx.orch.health.ensureReady();
      if (!ctx.orch.health.current?.gh.version) throw new Error('GitHub CLI is not installed: get gh from cli.github.com first');
      ctx.orch.health.ghAccount();
    },

    // ---------- your other machines ----------

    /** The window reaches the machine over ssh as soon as it is listed, so a new address waits for your yes. */
    async $saveMachine({ was, machine }: { was?: string; machine: MachineEdit }) {
      const list = ctx.orch.machines?.list() ?? [];
      const before = list.find((m) => m.name === was);
      if (list.some((m) => m.name === machine.name && m !== before)) throw new Error(`There is a machine named ${machine.name} already`);
      if (before?.ssh !== machine.ssh || machine.cli) await ctx.confirmRun({ message: `Connect to ${machine.ssh}?`, detail: `Claudestrator signs in there over ssh with your keys, and starts its engine for ${machine.workspace}${machine.cli ? ` with ${machine.cli}` : ''}.` });
      await ctx.orch.saveMachine(was ?? machine.name, machine);
    },

    async $removeMachine({ name }: { name: string }) {
      const yes = 'Remove';
      if ((await vscode.window.showWarningMessage(`Remove ${name} from your machines?`, { modal: true, detail: 'Only its entry in machines.yaml goes; its tasks go on there.' }, yes)) === yes) await ctx.orch.saveMachine(name, null);
    },
  } satisfies Partial<RpcHandlers>;
  return rpc;
}

export { settingsRpc, stateSummary };
