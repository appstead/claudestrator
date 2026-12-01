import * as vscode from 'vscode';
import * as path from 'path';
import { Orchestrator, settings } from './src/orchestrator';
import { SectionColors, TaskTree, escapeMd } from './src/tree';
import { DashboardPanel, deleteTask, openConfig } from './src/panel';
import * as view from '../core/src/view';
import { commandTaskId } from '../core/src/requests';
import { CHECKPOINT_TITLE } from '../core/src/describe';
import { installLauncher, refreshLauncher } from './src/cli-install';
import type { Route } from './src/panel';
import type { StoredLimits } from './src/orchestrator';

let orch: Orchestrator;

const notify = (kind: string): boolean => {
  const level = settings().get<string>('notifications');
  return level === 'all' || (level === 'needsYou' && kind === 'needsYou');
};

function open(context: vscode.ExtensionContext, route?: Route): DashboardPanel {
  return DashboardPanel.show({ context, orch, route });
}

async function pickTask(placeHolder: string, filter: (card: view.Card) => boolean = () => true): Promise<string | undefined> {
  if (!orch.engine) return undefined;
  const cards = (await orch.cards()).filter(filter);
  if (!cards.length) {
    vscode.window.showInformationMessage('No matching tasks.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    cards.map((c) => ({ label: c.title, description: `${c.taskId} · ${c.status.label}`, taskId: c.taskId })),
    { placeHolder, matchOnDescription: true }
  );
  return picked && picked.taskId;
}


function updateStatus(item: vscode.StatusBarItem, tree: TaskTree): void {
  const c = tree.counts();
  const parts = [];
  if (c.running) parts.push(`$(sync~spin) ${c.running}`);
  if (c.attention) parts.push(`$(bell-dot) ${c.attention}`);
  if (c.unseen) parts.push(`$(circle-filled) ${c.unseen}`);
  item.text = parts.length ? `$(hubot) ${parts.join('  ')}` : '$(hubot)';
  const running = tree.cards.filter((x) => x.status.group === 'running');
  const waiting = tree.cards.filter((x) => x.status.group === 'attention');
  const md = new vscode.MarkdownString(undefined, true);
  // Trusted for its own two links only; the live text holds repo and gate names from the config.
  md.isTrusted = { enabledCommands: ['claudestrator.newTask', 'claudestrator.open'] };
  md.appendMarkdown('**Claudestrator**\n\n');
  for (const x of running) md.appendMarkdown(`$(sync~spin) \`${x.taskId}\` ${escapeMd((x.live && x.live.text) || 'running')}\n\n`);
  for (const x of waiting) md.appendMarkdown(`$(bell-dot) \`${x.taskId}\` ${escapeMd(x.status.label)}\n\n`);
  for (const x of tree.cards.filter((y) => y.unseen)) md.appendMarkdown(`$(circle-filled) \`${x.taskId}\` new: ${escapeMd(x.status.label)}\n\n`);
  if (!running.length && !waiting.length) md.appendMarkdown('Nothing needs you right now.\n\n');
  md.appendMarkdown('[New task](command:claudestrator.newTask) · [Dashboard](command:claudestrator.open)');
  item.tooltip = md;
  item.backgroundColor = c.attention ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  item.show();
}

const resetIn = (unix?: number): string => {
  if (!unix) return '';
  const s = Math.max(0, Math.round(unix - Date.now() / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};

let limitsShown = 0;

/** `5h 31% · wk 26%`, like the Claude Code status line; warning colours from 80%. */
async function updateLimits(item: vscode.StatusBarItem, o: Orchestrator): Promise<void> {
  const n = ++limitsShown;
  const l = await o.limits();
  if (n !== limitsShown) return; // a newer update is on its way
  if (!l) return item.hide();
  const part = (label: string, w?: { pct: number }): string => (w ? `${label} ${w.pct}%` : '');
  item.text = `$(pulse) ${[part('5h', l.fiveHour), part('wk', l.sevenDay)].filter(Boolean).join(' · ')}`;
  const max = Math.max((l.fiveHour && l.fiveHour.pct) || 0, (l.sevenDay && l.sevenDay.pct) || 0);
  item.backgroundColor = max >= 95 ? new vscode.ThemeColor('statusBarItem.errorBackground') : max >= 80 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown('**Claude usage limits**\n\n');
  for (const [label, w] of [['5-hour', l.fiveHour], ['Weekly', l.sevenDay]] as [string, StoredLimits['fiveHour']][]) {
    if (w) md.appendMarkdown(`${label}: **${w.pct}%**${w.reset ? ' (window reset)' : w.resetsAt ? ` · resets in ${resetIn(w.resetsAt)}` : ''}\n\n`);
  }
  const mins = Math.round((Date.now() - (l.at || 0)) / 60000);
  md.appendMarkdown(`_${l.source === 'statusline' ? 'From your Claude Code status line' : 'Reported to the agents'} ${mins < 1 ? 'just now' : `${mins}m ago`}_`);
  item.tooltip = md;
  item.show();
}

interface LineArgs {
  ok: boolean | undefined;
  name: string;
  text?: string | undefined;
}

function activate(context: vscode.ExtensionContext) {
  orch = new Orchestrator(context);
  // What the engines report, every level with its task (Claudestrator: Show Log), from before the first engine starts.
  const log = vscode.window.createOutputChannel('Claudestrator', { log: true });
  const write = (data: Parameters<typeof view.logLine>[0]): void => {
    const { level, text } = view.logLine(data);
    log[level](text);
  };
  context.subscriptions.push(log, orch.onEngine((e) => e.name === 'log' && write(e.data)));
  const tree = new TaskTree(orch);
  const treeView = vscode.window.createTreeView('claudestrator.tasks', { treeDataProvider: tree, showCollapseAll: true });
  context.subscriptions.push(vscode.window.registerFileDecorationProvider(new SectionColors()));
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'claudestrator.open';
  status.name = 'Claudestrator';
  const limitsItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  limitsItem.command = 'claudestrator.open';
  limitsItem.name = 'Claudestrator: Claude limits';

  const refresh = async (): Promise<void> => {
    await tree.refresh();
    const c = tree.counts();
    const terms = orch.terminals.waiting();
    const why = [c.attention ? `${c.attention} task${c.attention === 1 ? '' : 's'}` : '', terms ? `${terms} Claude Code terminal${terms === 1 ? '' : 's'}` : ''].filter(Boolean);
    const total = c.attention + terms;
    treeView.badge = total ? { value: total, tooltip: `${why.join(' and ')} need${total === 1 ? 's' : ''} you` + (c.unseen ? `; ${c.unseen} new result${c.unseen === 1 ? '' : 's'}` : '') } : undefined;
    updateStatus(status, tree);
    await updateLimits(limitsItem, orch);
  };

  // A `claudestrator` launcher installed before runs this build from now on.
  const launcher = orch.cliLauncher();
  if (launcher) void refreshLauncher(launcher).catch((e: Error) => write({ level: 'warn', message: `The claudestrator launcher was not updated: ${e.message}` }));
  orch.init().then(refresh, (e: Error) => {
    write({ level: 'error', message: `Claudestrator could not start: ${e.stack || e.message}` });
    void vscode.window.showErrorMessage(view.plainNotice(`Claudestrator could not start: ${e.message}`));
  });

  // What an agent does now: the tree's line for its task, without reading every task again.
  context.subscriptions.push(orch.onEngine((e) => e.name === 'live' && tree.setLive(e.data.taskId, e.data.live)));

  // Notifications: a checkpoint, a finished task, a failure, a permission prompt. Their text comes from tasks, agents
  // and tools, so it goes through plainNotice: none of it becomes a link.
  orch.onEngine(async (e) => {
    const visible = DashboardPanel.current && DashboardPanel.current.panel.visible;
    if (e.name === 'checkpoint' && notify('needsYou') && !visible) {
      const { taskId, checkpoint, title } = e.data;
      const choice = await vscode.window.showInformationMessage(view.plainNotice(`${taskId} needs you: ${CHECKPOINT_TITLE[checkpoint.id]}`), { detail: title }, 'Open');
      if (choice) open(context, { name: 'task', taskId });
    } else if (e.name === 'finished' && notify('all')) {
      const { taskId, state } = e.data;
      // Only web addresses open, as on the dashboard: a PR's value is what `gh` printed.
      const prs = Object.values(state.prs || {}).filter(view.isWebLink);
      const msg = state.outcome === 'published' ? `${taskId}: draft PRs are open.` : `${taskId} is done.`;
      const choice = await vscode.window.showInformationMessage(view.plainNotice(msg), ...(prs.length ? ['Open PRs'] : []), 'Open');
      if (choice === 'Open PRs') prs.forEach((u) => vscode.env.openExternal(vscode.Uri.parse(u)));
      else if (choice) open(context, { name: 'task', taskId });
    } else if (e.name === 'log' && e.data.level === 'error' && notify('all') && !visible) {
      const { taskId, message } = e.data;
      const choice = await vscode.window.showErrorMessage(view.plainNotice(`${taskId ? `${taskId}: ` : ''}${message}`), ...(taskId ? ['Open'] : []));
      if (choice && taskId) open(context, { name: 'task', taskId });
    } else if (e.name === 'permission' && notify('needsYou') && !visible) {
      // A question for you, like a checkpoint: the dashboard, when it shows, asks it itself.
      const p = e.data;
      // A command the notification cannot show whole is allowed on the dashboard, where you read all of it.
      const { text, whole } = view.permissionNotice(p);
      const choice = await vscode.window.showWarningMessage(text, { detail: `Task ${p.taskId}` }, ...(whole ? ['Allow'] : []), 'Deny', 'Open');
      if (choice === 'Allow' || choice === 'Deny') {
        const answered = await orch.permissionReply({ requestId: p.requestId, allow: choice === 'Allow' }).catch((err: Error) => {
          void vscode.window.showErrorMessage(view.plainNotice(err.message));
          return true;
        });
        if (!answered) void vscode.window.showInformationMessage(view.plainNotice(`${p.agent}'s question was answered already: on the dashboard, or denied when nobody answered in time.`));
      } else if (choice === 'Open') open(context, { name: 'task', taskId: p.taskId });
    }
  }, null, context.subscriptions);

  // A Claude Code terminal opened from here: a question for you, or a finished Fix in chat, while you look elsewhere.
  // One you are looking at (its terminal has the focus, in a focused window) says nothing, and its turn is not new.
  const looking = (t: vscode.Terminal | undefined): boolean => Boolean(t && vscode.window.state.focused && vscode.window.activeTerminal === t);
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTerminal((t) => t && orch.terminals.seen(t)),
    orch.terminals.onDidChange(async ({ session: s, was }) => {
      void refresh();
      if (s.state === was) return;
      const terminal = orch.terminals.terminalOf(s.id);
      if (looking(terminal)) {
        if (terminal && s.state === 'done') orch.terminals.seen(terminal);
        return;
      }
      const ask = s.state === 'blocked' && notify('needsYou');
      const fixed = s.state === 'done' && notify(s.kind === 'fix' ? 'needsYou' : 'all');
      if (!ask && !fixed) return;
      const text = ask ? `${s.title} waits for your answer` : `${s.title} finished its turn${s.kind === 'fix' ? ': once the cause is fixed, retry the task' : ''}`;
      const choice = await vscode.window.showInformationMessage(view.plainNotice(text), { detail: ask && s.note ? view.plainNotice(s.note) : '' }, 'Show terminal', ...(s.taskId ? ['Open task'] : []));
      if (choice === 'Show terminal' && orch.terminals.terminalOf(s.id)) orch.terminals.show(s.id);
      else if (choice === 'Open task' && s.taskId) open(context, { name: 'task', taskId: s.taskId });
    })
  );

  const reg = (id: string, fn: (arg: unknown) => unknown): vscode.Disposable => vscode.commands.registerCommand(id, fn);
  context.subscriptions.push(
    orch,
    treeView,
    status,
    limitsItem,
    orch.onDidChange(() => void refresh()),
    reg('claudestrator.open', () => open(context, { name: 'home' })),
    reg('claudestrator.claudeTerminal', () => orch.openClaudeTerminal()),
    reg('claudestrator.newTask', (text) => open(context, { name: 'home', compose: typeof text === 'string' ? text : '' })),
    reg('claudestrator.checkReadiness', (text) => open(context, { name: 'home', scenario: 'readiness', compose: typeof text === 'string' ? text : '' })),
    reg('claudestrator.audit', (text) => open(context, { name: 'home', scenario: 'audit', compose: typeof text === 'string' ? text : '' })),
    reg('claudestrator.newTaskFromSelection', () => {
      const editor = vscode.window.activeTextEditor;
      const text = editor ? editor.document.getText(editor.selection) : '';
      const where = editor ? `\n\n(from ${vscode.workspace.asRelativePath(editor.document.uri)}:${editor.selection.start.line + 1})` : '';
      open(context, { name: 'home', compose: text ? `${text}${where}` : '' });
    }),
    reg('claudestrator.openTask', async (arg) => {
      const taskId = commandTaskId(arg) || (await pickTask('Open which task?'));
      if (taskId) open(context, { name: 'task', taskId });
    }),
    reg('claudestrator.openTaskInTab', async (arg) => {
      const taskId = commandTaskId(arg) || (await pickTask('Open which task in a tab?'));
      if (taskId) open(context, { name: 'task', taskId, tab: true });
    }),
    reg('claudestrator.answer', async (arg) => {
      const taskId = commandTaskId(arg) || (await pickTask('Which task?', (c) => c.status.key === 'waiting'));
      if (taskId) open(context, { name: 'task', taskId, focus: 'checkpoint' });
    }),
    reg('claudestrator.runTask', async (arg) => {
      const taskId = commandTaskId(arg) || (await pickTask('Resume which task?', (c) => c.status.resumable));
      if (!taskId) return;
      await orch.ensureReady();
      try {
        await orch.engine!.resume(taskId);
      } catch (e) {
        write({ level: 'error', message: (e as Error).message, taskId });
        vscode.window.showErrorMessage(view.plainNotice((e as Error).message));
      }
    }),
    reg('claudestrator.stopTask', async (arg) => {
      const taskId = commandTaskId(arg) || (await pickTask('Stop which task?', (c) => c.status.key === 'running'));
      const engine = taskId && orch.engineOf(taskId);
      if (engine) await engine.stop(taskId);
    }),
    reg('claudestrator.revealTaskFolder', (arg) => {
      const taskId = commandTaskId(arg);
      if (taskId) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(orch.engine!.svc.dir(taskId), 'events.ndjson')));
    }),
    // From the sidebar, without opening the dashboard; one that shows the task leaves it.
    reg('claudestrator.deleteTask', async (arg) => {
      const taskId = commandTaskId(arg) || (await pickTask('Delete which task?', (c) => c.status.key !== 'running'));
      const engine = orch.engine;
      if (!taskId || !engine) return;
      try {
        if ((await deleteTask({ engine, taskId })).deleted && DashboardPanel.current) DashboardPanel.current.taskDeleted(taskId);
      } catch (e) {
        write({ level: 'error', message: (e as Error).message, taskId });
        void vscode.window.showErrorMessage(view.plainNotice((e as Error).message));
      }
    }),
    reg('claudestrator.agents', () => open(context, { name: 'agents' })),
    reg('claudestrator.repos', () => open(context, { name: 'repos' })),
    reg('claudestrator.settings', () => open(context, { name: 'settings' })),
    reg('claudestrator.setup', () => open(context, { name: 'setup' })),
    reg('claudestrator.openConfig', () => {
      if (!orch.root) return vscode.window.showWarningMessage('Open a folder first.');
      return openConfig(orch.root, 'project');
    }),
    reg('claudestrator.checkHealth', async () => {
      const h = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking Claude Code, Git and GitHub CLI…' }, () => orch.refreshHealth());
      const line = ({ ok, name, text }: LineArgs): string => `${ok ? '✓' : '✗'} ${name}${text ? `: ${text}` : ''}`;
      const detail = [line({ ok: h.claude.ok, name: 'Claude Code', text: h.claude.version || h.claude.error }), line({ ok: h.git.ok, name: 'Git', text: h.git.version }), line({ ok: h.gh.ok, name: 'GitHub CLI', text: h.gh.ok ? h.gh.account || h.gh.version : h.gh.error })].join('\n');
      vscode.window.showInformationMessage(h.claude.ok && h.git.ok ? 'Claudestrator is ready.' : 'Claudestrator needs attention.', { modal: true, detail });
    }),
    reg('claudestrator.showLog', () => log.show()),
    reg('claudestrator.installCli', async () => {
      const launcher = orch.cliLauncher();
      if (!launcher) return;
      try {
        const { file, onPath } = await installLauncher(launcher);
        const tip = onPath ? 'Try `claudestrator tasks` in a terminal of a Claudestrator workspace.' : `Its folder is not on your PATH yet: add ${path.dirname(file)} to it in your shell's profile.`;
        void vscode.window.showInformationMessage(`Installed ${file}. ${tip}`);
      } catch (e) {
        void vscode.window.showErrorMessage(view.plainNotice(`The command-line tool was not installed: ${(e as Error).message}`));
      }
    }),
    reg('claudestrator.stopBackgroundEngine', async () => {
      const go = await vscode.window.showWarningMessage('Stop the background engine?', { modal: true, detail: 'The tasks it runs stop now; each resumes from the same step when you resume it.' }, 'Stop');
      if (go) void vscode.window.showInformationMessage(await orch.stopBackground());
    }),
    reg('claudestrator.refresh', async () => {
      await orch.rebuild();
      await orch.refreshHealth();
      await refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void orch.rebuild()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudestrator.workspaceFolder')) void orch.rebuild();
      if (e.affectsConfiguration('claudestrator.claudePath')) orch.runAside(orch.refreshHealth(), 'Finding Claude Code');
      else if (e.affectsConfiguration('claudestrator.settingSources')) orch.runAside(orch.refreshDefaults(true), 'Reading the models and defaults');

    })
  );

  // Ages in the tree ("5m ago") drift; refresh them now and then.
  const tick = setInterval(() => tree.cards.length && void refresh(), 60000);
  context.subscriptions.push({ dispose: () => clearInterval(tick) });

  // For integration tests and other extensions.
  return { orchestrator: orch, tree, DashboardPanel };
}

async function deactivate(): Promise<void> {
  // Agents are child processes of this window; stop them cleanly so their tasks resume from the same step. Those of
  // the background engine are not: they go on.
  if (orch) await orch.stopAll('VS Code closed the workspace');
}

export { activate, deactivate };
