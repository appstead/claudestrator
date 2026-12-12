// What an agent session and a check run in: the settings Claude Code is started with, the sandbox around commands, and
// which folders and hosts are out of an agent's reach.
import * as os from 'os';
import * as path from 'path';
import { protectedPaths } from './config';
import { otherProjects, type StateLayout } from './state';
import { exists, ownTempRoot } from './files';
import { GitRepo, getChildEnv } from './git';
import { withoutCredentials } from './gates';
import { inGitMetadata } from './guard';
import { TOKEN_ENV, type HookServer } from './hookserver';
import { probeSandbox, sandboxFix, sandboxLauncher, sandboxProblem, type Launcher, type SandboxPolicy } from './sandbox';
import { sessionSettings, credentialVars, REGISTRIES, SECRET_PATHS } from './settings';
import { hostOf } from './tool-policy';
import { EngineError } from './errors';
import type { AtlassianClient } from './atlassian';
import type { Config, TaskState } from './types';
import type { McpIntake, Tracker } from './engine-shared';

/** What a session's settings are made of. */
export interface AgentSettingsArgs {
  writeRoots: string[];
  cwd: string;
  config: Config;
  runsOutside?: string[];
  envFiles?: string[];
  sandbox?: boolean;
}

/** What the sandbox and the session settings read of the engine. */
export interface SandboxContext {
  readonly workspace: string;
  readonly layout: StateLayout;
  readonly home: string | undefined;
  readonly hooks: HookServer;
  secretFiles(): string[];
  sandbox(policy: SandboxPolicy): Launcher;
  /** Whether the sandbox started here once: it is not probed again. */
  sandboxReady: boolean;
  atlassian(): AtlassianClient | null;
  mcpIntake(tracker: Tracker): Promise<McpIntake | null>;
}

interface AgentEnvArgs {
  hookEnv: Record<string, string>;
  config: Config;
  sandbox?: boolean | undefined;
}

export class AgentSandbox {
  /** The work directory's other projects, as last read: no agent, check or hook of this one reads them. */
  #hidden: string[] = [];

  constructor(private readonly ctx: SandboxContext) {}

  /** Reads the other projects again: before each session, so one made while the engine runs is among them. */
  async refreshHidden(): Promise<void> {
    this.#hidden = await otherProjects({ home: this.ctx.home ?? os.homedir(), layout: this.ctx.layout });
  }

  /**
   * A session's settings (`--settings`): the guard hook in front of every tool call, and what Claude Code enforces
   * itself: deny rules for secrets and pushes, and the sandbox around shell commands (writes only in `writeRoots`).
   */
  agentSettings({ writeRoots, cwd, config, runsOutside = [], envFiles = [], sandbox = config.policy.sandbox }: AgentSettingsArgs): Record<string, unknown> {
    return sessionSettings({
      hooks: this.ctx.hooks.settings(),
      guard: this.ctx.hooks.host(),
      writeRoots,
      protect: [...protectedPaths({ workspace: this.ctx.workspace, layout: this.ctx.layout, config }), ...runsOutside, ...config.pluginDirs, ownTempRoot()],
      secrets: [...this.ctx.secretFiles(), ...envFiles],
      hidden: this.#hidden,
      // The guard token is named so Claude Code does not take it for a credential; shell commands still never see it.
      envVars: [...credentialVars(getChildEnv()), TOKEN_ENV],
      cwd,
      sandbox,
      network: config.policy.network,
      writable: config.policy.writable,
      localPorts: config.policy.localPorts,
    });
  }

  /**
   * The dotenv files of the repos an agent reads, which neither its Read tool nor its commands may read: a deny rule
   * covers Read by name anywhere, but the sandbox needs them by path (bubblewrap binds files, not patterns).
   */
  async envFiles(dirs: string[]): Promise<string[]> {
    const found = await Promise.all([...new Set(dirs)].map(async (d) => ((await exists(d)) ? new GitRepo(d).envFiles() : [])));
    return found.flat();
  }

  /**
   * How checks and git hooks start, writing only in `allowWrite` (never its `.git` unless `git`), reading no
   * credential, reaching only the registries: the agents' own sandbox, since they run code the agents changed. None
   * with `policy.sandbox: false` or on native Windows, where the agents have none either.
   */
  sandboxFor(config: Config, allowWrite: string[], { git = false, runsOutside = [] }: { git?: boolean; runsOutside?: string[] } = {}): Launcher | undefined {
    if (!config.policy.sandbox || process.platform === 'win32') return undefined;
    return this.ctx.sandbox({
      allowWrite: [...allowWrite, ...config.policy.writable],
      denyWrite: [...(git ? [] : allowWrite.map((d) => path.join(d, '.git'))), ...runsOutside, ...config.pluginDirs, ...protectedPaths({ workspace: this.ctx.workspace, layout: this.ctx.layout, config })],
      denyRead: [...SECRET_PATHS, ...this.ctx.secretFiles(), ...this.#hidden],
      network: [...REGISTRIES, ...config.policy.network],
      localPorts: config.policy.localPorts,
    });
  }

  /**
   * The hosts an MCP read of this task may name: `policy.network`, and the Atlassian site the task comes from or tickets
   * are read on, which Atlassian's tools take as their cloud id.
   */
  async webHosts(s: TaskState, config: Config): Promise<string[]> {
    if (s.source.kind === 'linear') return [...config.policy.network, hostOf(s.source.url)];
    const client = this.ctx.atlassian();
    const via = s.source.kind === 'jira' || s.source.kind === 'confluence' ? await this.ctx.mcpIntake('atlassian').catch(() => null) : null;
    const sites = [s.source.kind === 'jira' ? s.source.site : s.source.kind === 'confluence' ? s.source.url : undefined, client && client.site, via && via.site];
    return [...config.policy.network, ...sites.filter((x): x is string => Boolean(x)).map(hostOf)];
  }

  /**
   * What of these checkouts runs outside the sandbox, so no agent and no check writes it:
   * - the folder git runs hooks from, where it sits in the working tree (husky's `.husky/_`, `core.hooksPath`): what
   *   lands there runs with your next git command, and it is git-ignored, so no diff would show it;
   * - Claude Code's settings of the repo (`.claude/`, `.mcp.json`): the next agent's session loads them (the `project`
   *   setting source), and their hooks and MCP servers, and the scripts those name, run outside its sandbox;
   * - its `CLAUDE.local.md`: the next agent's session (and yours) takes it as instructions, and it is git-ignored, so no
   *   diff would show what an agent planted there.
   */
  async runsOutside(dirs: string[]): Promise<string[]> {
    const hooks = await Promise.all(dirs.map((d) => new GitRepo(d).hooksDir()));
    // VS Code's too: a task of `.vscode/tasks.json` can run when the folder opens, and its settings name programs.
    const claude = dirs.flatMap((d) => [path.join(d, '.claude'), path.join(d, '.mcp.json'), path.join(d, '.vscode'), path.join(d, 'CLAUDE.local.md')]);
    return [...new Set([...hooks.filter((h): h is string => h !== null && !inGitMetadata(h)), ...claude])];
  }

  /**
   * Fails at once, before an agent runs, when its commands, checks or hooks are to run in a sandbox this machine cannot
   * start (Linux without bubblewrap, socat or ripgrep, or one that forbids user namespaces; a VS Code with too old a
   * Node), rather than after the agent's work.
   */
  async ensureSandbox(config: Config): Promise<void> {
    const launch = this.sandboxFor(config, [this.ctx.workspace]);
    if (!launch || this.ctx.sandboxReady) return;
    const problem = (this.ctx.sandbox === sandboxLauncher && sandboxProblem()) || (await probeSandbox({ launch, env: withoutCredentials(getChildEnv()) }));
    if (problem) {
      throw new EngineError('sandbox_unavailable', `agents' commands, checks and git hooks run in the sandbox (policy.sandbox), and it does not start here: ${problem}. To go on, ${sandboxFix({ problem })}turn the sandbox off in Settings → Safety.`);
    }
    this.ctx.sandboxReady = true;
  }

  /**
   * The environment of a session besides the inherited one: its guard token, and with the sandbox off, Claude Code's
   * scrub, which strips credentials from what its shell commands, hooks and MCP servers inherit (the sandbox does that
   * for shell commands by name).
   */
  agentEnv({ hookEnv, config, sandbox = config.policy.sandbox }: AgentEnvArgs): Record<string, string> {
    return { ...hookEnv, ...(!sandbox && { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }) };
  }
}
