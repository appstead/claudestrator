// Claude Code in a terminal with Claudestrator in context: the bridge its sessions start and follow tasks through, the
// MCP config that reaches it, and where they reach it, kept while one is open so a reload listens there again.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { Engine } from '../../core/src/engine';
import { exists, writeAtomic } from '../../core/src/files';
import { BridgeServer, engineOps } from '../../core/src/bridge';
import { bridgeMcpConfig, terminalAgents, terminalArgs, terminalPrompt } from '../../core/src/terminal';
import { projectConfigFile } from '../../core/src/config';
import type { TerminalSessions } from './terminals';
import type { ConfigResult } from './orchestrator';
import type { HealthChecks } from './health';
import type { Accounts } from './accounts';
import type { McpService } from './mcp-service';

/** Where this window's Claude terminals reach the bridge, and with which token, while one is open: a reload keeps them. */
const BRIDGE_PORT = 'claudestrator.terminalBridgePort';
const BRIDGE_SECRET_KEY = 'claudestrator.terminalBridgeToken';

interface ClaudeTerminalsArgs {
  sessions: TerminalSessions;
  workspaceState: vscode.Memento;
  secrets: vscode.SecretStorage;
  /** The extension's own storage folder: what versions before the MCP folder wrote there goes. */
  storage: () => string;
  /** The folder of the MCP configs this window writes: no agent reads it. */
  mcpDir: () => string;
  engine: () => Engine | null;
  root: () => string | null;
  config: () => Promise<ConfigResult>;
  health: Pick<HealthChecks, 'ensureReady' | 'claudeCommand'>;
  accounts: Pick<Accounts, 'terminalEnv'>;
  mcp: Pick<McpService, 'serverNames'>;
}

class ClaudeTerminals {
  bridge: BridgeServer | null = null;
  readonly #args: ClaudeTerminalsArgs;

  constructor(args: ClaudeTerminalsArgs) {
    this.#args = args;
    args.sessions.onDidEmpty((kind) => void (kind === 'claude' && this.forget().catch(() => undefined)));
  }

  /** A Claude terminal's MCP config: the bridge's address and token, by the bridge's port (one per window). */
  mcpFile(port: number): string {
    return path.join(this.#args.mcpDir(), `terminal-${port}.json`);
  }

  /** After a reload: the bridge where this window's Claude terminals still reach it, while one is open. */
  async resume(): Promise<void> {
    // What a version before the folder wrote, outside it: agents could read it.
    for (const old of ['agent-mcp.json', 'terminal-mcp.json']) await fs.promises.rm(path.join(this.#args.storage(), old), { force: true });
    if (!this.#args.sessions.alive('claude')) return this.forget();
    const port = this.#args.workspaceState.get(BRIDGE_PORT);
    const token = await this.#args.secrets.get(BRIDGE_SECRET_KEY);
    if (typeof port !== 'number' || !token) return;
    this.bridge = this.bridge || new BridgeServer(engineOps(this.#args.engine));
    await this.bridge.listen({ port, token });
  }

  /** No Claude terminal is open: where they reached the bridge is no longer kept, nor their config. */
  async forget(): Promise<void> {
    const port = this.#args.workspaceState.get(BRIDGE_PORT);
    if (typeof port === 'number') await fs.promises.rm(this.mcpFile(port), { force: true });
    await this.#args.workspaceState.update(BRIDGE_PORT, undefined);
    await this.#args.secrets.delete(BRIDGE_SECRET_KEY);
  }

  /**
   * Claude Code in a terminal, with Claudestrator in context: told of the workspace's repos, agents, scenarios and
   * tasks, with its agents as subagents, and the bridge to start and follow tasks. In the workspace folder, under the
   * agents' account.
   */
  async open(): Promise<void> {
    const root = this.#args.root();
    const engine = this.#args.engine();
    if (!root || !engine) throw new Error('Open a workspace folder first');
    await this.#args.health.ensureReady();
    const r = await this.#args.config();
    if (!r.ok) throw new Error(`The config has errors: ${r.errors.map((e) => e.message).join('; ')}`);
    const ops = engineOps(this.#args.engine);
    this.bridge = this.bridge || new BridgeServer(ops);
    const remembered = this.#args.workspaceState.get(BRIDGE_PORT);
    const reach = await this.bridge.listen({ port: typeof remembered === 'number' ? remembered : undefined, token: await this.#args.secrets.get(BRIDGE_SECRET_KEY) });
    const port = this.bridge.port()!;
    const file = this.mcpFile(port);
    await writeAtomic(file, JSON.stringify(bridgeMcpConfig(reach)), { mode: 0o600 });
    await this.#args.workspaceState.update(BRIDGE_PORT, port);
    await this.#args.secrets.store(BRIDGE_SECRET_KEY, reach.token);
    const configFile = projectConfigFile(root);
    const prompt = terminalPrompt({ workspace: root, tasksDir: engine.layout.tasks, config: r.config, configFile: (await exists(configFile)) ? configFile : null, tasks: await ops.tasks().catch(() => []) });
    const agents = terminalAgents(r.config, await this.#args.mcp.serverNames());
    const inside = (dir: string): boolean => !path.relative(root, dir).startsWith('..') && !path.isAbsolute(path.relative(root, dir));
    const addDirs = Object.values(r.config.repos).map((x) => path.resolve(root, x.path)).filter((dir) => !inside(dir));
    await this.#args.sessions.open({
      kind: 'claude',
      title: 'Claude · Claudestrator',
      command: this.#args.health.claudeCommand(),
      args: (settings) => terminalArgs({ prompt, agents, mcpConfig: file, addDirs, settings }),
      cwd: root,
      env: this.#args.accounts.terminalEnv(),
      icon: 'sparkle',
    });
  }

  dispose(): void {
    this.bridge?.dispose();
  }
}

export { ClaudeTerminals };
