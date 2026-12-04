// The engine of a workspace folder, made with what this window knows (its Claude Code, account, MCP servers and
// credentials), and the watchers that tell the window what other processes change: another window, the CLI, the
// background engine.
import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { Engine } from '../../core/src/engine';
import { ClaudeRunner } from '../../core/src/runner';
import type { HookServer } from '../../core/src/hookserver';
import { SeenTasks } from '../../core/src/seen';
import * as mcpConfig from '../../core/src/mcp';
import { userConfigFile } from '../../core/src/config';
import type { StateLayout } from '../../core/src/state';
import { settings } from './settings';
import type { HealthChecks } from './health';
import type { Accounts } from './accounts';
import type { McpService } from './mcp-service';
import type { Credentials } from './credentials';

// What a current Claude Code accepts; used until the real `claude --help` has been read.
const DEFAULT_FLAGS = ['--include-partial-messages', '--tools', '--setting-sources', '--max-budget-usd', '--max-turns', '--json-schema', '--name', '--effort', '--mcp-config', '--strict-mcp-config'];

interface CreateEngineArgs {
  root: string;
  layout: StateLayout;
  hooks: HookServer;
  /** Where the finished tasks you have opened are kept. */
  globalState: vscode.Memento;
  health: Pick<HealthChecks, 'claudeCommand' | 'current'>;
  accounts: Pick<Accounts, 'agentEnv' | 'choice'>;
  mcp: Pick<McpService, 'agentFile' | 'serverNames' | 'intakeServer'>;
  credentials: Pick<Credentials, 'atlassian' | 'bitbucket'>;
  /** Files no agent reads. */
  secretFiles: () => string[];
  /** A task was opened, or its seen mark went. */
  onSeen: () => void;
}

/** The engine of `root`, its tasks in `layout`: its sessions run as this window says when each starts. */
function createEngine({ root, layout, hooks, globalState, health, accounts, mcp, credentials, secretFiles, onSeen }: CreateEngineArgs): Engine {
  const runner = new ClaudeRunner({
    command: () => health.claudeCommand(),
    version: () => health.current?.claude.version,
    flags: () => new Set(health.current?.claude.flags || DEFAULT_FLAGS),
    settingSources: () => settings().get<string[]>('settingSources') || null,
    mcpConfig: () => mcpConfig.writeUserMcpConfig(mcp.agentFile(), accounts.agentEnv().CLAUDE_CONFIG_DIR),
    mcpServers: () => mcp.serverNames(),
    env: (): NodeJS.ProcessEnv => {
      const dir = accounts.choice().dir;
      return dir ? { CLAUDE_CONFIG_DIR: dir } : {};
    },
  });
  // Which finished tasks you have opened: this machine's, per workspace folder, as the account limits are.
  const seenKey = `claudestrator.seen:${root}`;
  const seen = new SeenTasks({ get: () => globalState.get(seenKey), set: (v) => globalState.update(seenKey, v) });
  seen.onChange(onSeen);
  return new Engine({
    workspace: root,
    layout,
    runner,
    hooks,
    seen,
    // The account its sessions start under, as the runner's env names it.
    account: () => accounts.choice().dir || '',
    atlassian: () => credentials.atlassian(),
    bitbucket: () => credentials.bitbucket(),
    mcpIntake: (tracker) => mcp.intakeServer(tracker),
    askPermissions: () => settings().get('askPermissions') === true,
    secretFiles,
  });
}

interface WatchArgs {
  root: string;
  layout: StateLayout;
  /** The window's engine now, which tells its own writes from another process's. */
  engine: () => Engine | null;
  /** The tasks changed: the list is read again. */
  changed: () => void;
  /** The project's config changed. */
  configChanged: () => void;
  /** The tasks may be elsewhere now: a folder of `.orch` went, or your own config's workDir changed. */
  moved: () => void;
}

/** Watches the tasks' logs and folders, the project's config and your own; disposing ends the watchers and their timers. */
function watchWorkspace({ root, layout, engine, changed, configChanged, moved }: WatchArgs): vscode.Disposable {
  const base = vscode.Uri.file(root);
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const later = (): void => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(changed, 300);
  };
  // The engine announces its own appends right away; the watcher is for the others (another window, the CLI).
  const elsewhere = (uri: vscode.Uri): void => {
    const current = engine();
    if (!current) return later();
    const taskId = path.basename(path.dirname(uri.fsPath));
    void current.svc.isOwnWrite(taskId).then((own) => {
      if (own) return;
      later();
      void current.changedElsewhere(taskId).catch(() => undefined);
    }, later);
  };
  // From the tasks folder, not the project's: outside the workspace VS Code watches a pattern with folders in it
  // recursively, and the project's folder holds the worktrees, whole checkouts with their builds.
  const tasks = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(layout.tasks), '*/events.ndjson'));
  tasks.onDidChange(elsewhere);
  tasks.onDidCreate(elsewhere);
  tasks.onDidDelete(later);
  // A task's folder going is reported as that folder, never the log inside it (VS Code and the shim alike): another
  // window's Delete, or its Move out of .orch, which this one follows.
  const folders = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(layout.tasks), '*'), true, true, false);
  folders.onDidDelete(() => {
    later();
    if (layout.legacy && !stopped) moved();
  });
  let ctimer: NodeJS.Timeout | undefined;
  const configLater = (): void => {
    if (stopped) return;
    clearTimeout(ctimer);
    ctimer = setTimeout(configChanged, 200);
  };
  const cfg = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, '.claudestrator/**'));
  cfg.onDidChange(configLater);
  cfg.onDidCreate(configLater);
  cfg.onDidDelete(configLater);
  // Your own config says where the work directory is (workDir): the engine goes where it says, as every other
  // window, the background engine and the config's snapshots do, not where it was when the window opened.
  let utimer: NodeJS.Timeout | undefined;
  const userLater = (): void => {
    if (stopped) return;
    clearTimeout(utimer);
    utimer = setTimeout(moved, 200);
  };
  const mine = userConfigFile(os.homedir());
  const user = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(mine)), path.basename(mine)));
  user.onDidChange(userLater);
  user.onDidCreate(userLater);
  user.onDidDelete(userLater);
  // The debounce timers end with the watchers: a refresh for a root that was left, or for a disposed orchestrator, never fires.
  const timers: vscode.Disposable = {
    dispose: () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(ctimer);
      clearTimeout(utimer);
    },
  };
  const all = [tasks, folders, cfg, user, timers];
  return { dispose: () => all.forEach((d) => d.dispose()) };
}

export { createEngine, watchWorkspace };
