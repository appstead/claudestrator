// The account's MCP servers as this window sees them: the last check of `claude mcp list`, the servers each
// tracker's tickets are read with, sign-ins in a terminal, and the file of servers the agents are started with.
import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as path from 'path';
import * as mcp from '../../core/src/mcp';
import { exec, getChildEnv } from '../../core/src/git';
import type { EngineEvent } from '../../core/src/wire';
import { settings } from './settings';

interface McpState {
  servers: mcp.McpServer[];
  checking: boolean;
  checkedAt: string | null;
  error: string | null;
}

interface McpLogin {
  since: number;
  terminal: vscode.Terminal;
}

const UNCHECKED: McpState = { servers: [], checking: false, checkedAt: null, error: null };

interface McpServiceArgs {
  /** The folder of the MCP configs the window writes: no agent reads it. */
  dir: () => string;
  root: () => string | null;
  /** The account folder the agents use (none: the default one). */
  account: () => string | null | undefined;
  command: () => string;
  env: () => NodeJS.ProcessEnv;
  /** The state changed: the views show it again. */
  changed: () => void;
  emit: (e: EngineEvent) => void;
  untilEnded: (terminal: vscode.Terminal, ended: (code: number | undefined) => void) => void;
}

class McpService {
  state: McpState = UNCHECKED;
  readonly #args: McpServiceArgs;
  readonly #logins = new Map<string, McpLogin>();

  constructor(args: McpServiceArgs) {
    this.#args = args;
  }

  get dir(): string {
    return this.#args.dir();
  }

  /**
   * The account's MCP servers for the agents (`--mcp-config`), with their tokens: the agents themselves never read it.
   * One per workspace and account: another window, with another account, writes its own.
   */
  agentFile(): string {
    const key = crypto.createHash('sha256').update(`${this.#args.root() ?? ''}\0${this.#args.account() ?? ''}`).digest('hex').slice(0, 16);
    return path.join(this.dir, `agent-${key}.json`);
  }

  /** Another account: other servers, none checked yet. */
  forget(): void {
    this.state = UNCHECKED;
  }

  /**
   * Starts a health check unless one runs. Resolves once the configured list is in (it shows at once); the states
   * arrive after a few seconds. Never rejects: a failed check is its `error`.
   */
  async refresh(): Promise<void> {
    const workspace = this.#args.root();
    if (!workspace || this.state.checking) return;
    // Exactly the CLAUDE_CONFIG_DIR the CLI gets (none means ~/.claude.json), so the list matches `claude mcp list`.
    const configDir = this.#args.env().CLAUDE_CONFIG_DIR;
    this.state = { ...this.state, checking: true };
    const servers = this.state.servers.length ? this.state.servers : await mcp.configuredMcpServers(workspace, configDir).catch(() => []);
    this.state = { ...this.state, servers };
    this.#args.changed();
    void this.check({ workspace, configDir, servers });
  }

  private async check({ workspace, configDir, servers }: { workspace: string; configDir: string | undefined; servers: mcp.McpServer[] }): Promise<void> {
    try {
      const r = await mcp.checkMcpServers({ command: this.#args.command(), workspace, configDir, env: this.#args.env() });
      this.state = { ...r, checking: false, error: r.error || null };
    } catch (e) {
      this.state = { servers, checking: false, checkedAt: new Date().toISOString(), error: (e as Error).message };
    }
    this.#args.changed();
  }

  /** Every MCP server Claude Code may load for the account: the ones the last check listed, and the ones its config files name. */
  async serverNames(): Promise<string[]> {
    const root = this.#args.root();
    const configured = root ? await mcp.configuredMcpServers(root, this.#args.env().CLAUDE_CONFIG_DIR).catch(() => []) : [];
    return [...new Set([...this.state.servers, ...configured].map((x) => x.name))];
  }

  /**
   * A connected (or, before the first check, configured) MCP server the intake can read a tracker's ticket with:
   * Atlassian's for Jira and Confluence, Linear's for Linear.
   */
  async intakeServer(tracker: 'atlassian' | 'linear' = 'atlassian') {
    const names = tracker === 'linear' ? /linear/i : /atlassian|jira|confluence/i;
    const fits = (x: mcp.McpServer): boolean => names.test(`${x.name} ${x.target || ''}`) && !x.missing && !x.disabled;
    const root = this.#args.root();
    const list = this.state.servers.length ? this.state.servers : root ? await mcp.configuredMcpServers(root, this.#args.env().CLAUDE_CONFIG_DIR) : [];
    const hit = list.find((x) => fits(x) && x.state === 'connected') || (!this.state.checkedAt && list.find(fits));
    if (!hit) return null;
    return { server: hit.name, site: tracker === 'atlassian' ? settings().get<string>('atlassian.site') || undefined : undefined };
  }

  /** The state as the Integrations page shows it: which servers can be signed in to, and which sign-ins are open. */
  view() {
    return {
      ...this.state,
      servers: this.state.servers.map((s) => ({ ...s, canLogin: mcp.canLogin(s), login: this.#logins.has(s.name) ? { since: this.#logins.get(s.name)!.since } : null })),
    };
  }

  /**
   * `claude mcp login <name>` in an integrated terminal: it needs a real terminal (it may ask you to paste the
   * redirect URL), and you see what it does. When it exits or you close it, the list is checked again.
   */
  login(name: string): void {
    if (!mcp.isMcpName(name)) throw new Error('not an MCP server name');
    const open = this.#logins.get(name);
    if (open) {
      open.terminal.show();
      return;
    }
    const terminal = vscode.window.createTerminal({
      name: `MCP sign-in · ${name}`,
      shellPath: this.#args.command(),
      shellArgs: ['mcp', 'login', name],
      cwd: this.#args.root() as string,
      env: { PATH: getChildEnv().PATH, CLAUDE_CONFIG_DIR: this.#args.account() || null },
      iconPath: new vscode.ThemeIcon('key'),
    });
    terminal.show();
    const entry: McpLogin = { since: Date.now(), terminal };
    this.#logins.set(name, entry);
    this.#args.changed();
    this.#args.untilEnded(terminal, (code) => {
      if (this.#logins.get(name) !== entry) return;
      this.#logins.delete(name);
      const message = code === 0 ? `${name}: signed in` : code === undefined ? `${name}: sign-in terminal closed; checking the server again` : `${name}: sign-in did not finish (exit ${code}); see the terminal`;
      this.#args.emit({ name: 'mcpLogin', data: { server: name, ok: code === 0, kind: code === 0 ? 'ok' : code === undefined ? 'info' : 'error', message } });
      void this.refresh();
    });
  }

  showLogin(name: string): void {
    this.#logins.get(name)?.terminal.show();
  }

  cancelLogin(name: string): void {
    this.#logins.get(name)?.terminal.dispose();
  }

  async details(name: string): Promise<string> {
    if (!mcp.isMcpName(name)) throw new Error('not an MCP server name');
    const r = await exec(this.#args.command(), ['mcp', 'get', name], { cwd: this.#args.root() as string, timeoutMs: 60000, env: this.#args.env() });
    return mcp.redactMcpDetails((r.stdout || r.stderr).trim());
  }
}

export { McpService };
export type { McpState };
