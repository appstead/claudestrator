import * as vscode from 'vscode';
import * as path from 'path';
import { Orchestrator } from './src/orchestrator';
import { settings } from './src/settings';
import { SectionColors, TaskTree, escapeMd } from './src/tree';
import { deleteTask, openConfig } from './src/panel';
import { DashboardPanel } from './src/webview-panel';
import * as view from '../core/src/view';
import { commandTaskId } from '../core/src/requests';
import { noticeFor, noticeLevel, wanted, type NoticeAction } from '../core/src/notices';
import { installLauncher, refreshLauncher } from './src/cli-install';
import type { Route } from './src/panel';
import type { StoredLimits } from './src/orchestrator';

let orch: Orchestrator;


/** Whether the notifications setting lets a notice of this kind through. */
const notify = (kind: 'needsYou' | 'all'): boolean => wanted(noticeLevel(settings().get('notifications')), kind);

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


/** What needs you, in words; else how many tasks run and how many results are new. */
function statusText({ attention, running, unseen }: ReturnType<TaskTree['counts']>): string {
  if (attention) return `Claudestrator: ${attention} ${attention === 1 ? 'task needs' : 'tasks need'} you`;
  const parts = [running ? `$(sync~spin) ${running} running` : '', unseen ? `${unseen} new` : ''].filter(Boolean);
  return parts.length ? `Claudestrator: ${parts.join(', ')}` : 'Claudestrator';
}

function updateStatus(item: vscode.StatusBarItem, tree: TaskTree): void {
  item.text = statusText(tree.counts());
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
  const l = await o.accounts.limits();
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
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  status.command = 'claudestrator.open';
  status.name = 'Claudestrator';
  const limitsItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 49);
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
  const launcher = orch.background.cliLauncher();
  if (launcher) void refreshLauncher(launcher).catch((e: Error) => write({ level: 'warn', message: `The claudestrator launcher was not updated: ${e.message}` }));
  orch.init().then(refresh, (e: Error) => {
    write({ level: 'error', message: `Claudestrator could not start: ${e.stack || e.message}` });
    void vscode.window.showErrorMessage(view.plainNotice(`Claudestrator could not start: ${e.message}`));
  });

  // What an agent does now: the tree's line for its task, without reading every task again.
  context.subscriptions.push(orch.onEngine((e) => e.name === 'live' && tree.setLive(e.data.taskId, e.data.live)));

  // Notifications: a checkpoint, a finished task, a failure, a permission prompt. What each says, and offers, is the
  // core's (notices.ts), as in every host.
  orch.onEngine(async (e) => {
    const n = noticeFor(e, noticeLevel(settings().get('notifications')));
    if (!n || (n.whenAway && DashboardPanel.current && DashboardPanel.current.panel.visible)) return;
    const labels: Record<NoticeAction, string> = { open: 'Open', openPrs: 'Open PRs', allow: 'Allow', deny: 'Deny' };
    const show = { info: vscode.window.showInformationMessage, warning: vscode.window.showWarningMessage, error: vscode.window.showErrorMessage }[n.severity];
    const choice = await show(n.text, n.detail === null ? {} : { detail: n.detail }, ...n.actions.map((a) => labels[a]));
    const action = n.actions.find((a) => labels[a] === choice);
    if (action === 'openPrs') n.prs.forEach((u) => vscode.env.openExternal(vscode.Uri.parse(u)));
    else if (action === 'open' && n.taskId) open(context, { name: 'task', taskId: n.taskId });
    else if ((action === 'allow' || action === 'deny') && e.name === 'permission') {
      const p = e.data;
      const answered = await orch.permissionReply({ requestId: p.requestId, allow: action === 'allow' }).catch((err: Error) => {
        void vscode.window.showErrorMessage(view.plainNotice(err.message));
        return true;
      });
      if (!answered) void vscode.window.showInformationMessage(view.plainNotice(`${p.agent}'s question was answered already: on the dashboard, or denied when nobody answered in time.`));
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
    reg('claudestrator.claudeTerminal', () => orch.claudeTerminals.open()),
    reg('claudestrator.newTask', (text) => open(context, { name: 'newtask', compose: typeof text === 'string' ? text : '' })),
    reg('claudestrator.checkReadiness', (text) => open(context, { name: 'newtask', scenario: 'readiness', compose: typeof text === 'string' ? text : '' })),
    reg('claudestrator.audit', (text) => open(context, { name: 'newtask', scenario: 'audit', compose: typeof text === 'string' ? text : '' })),
    reg('claudestrator.newTaskFromSelection', () => {
      const editor = vscode.window.activeTextEditor;
      const text = editor ? editor.document.getText(editor.selection) : '';
      const where = editor ? `\n\n(from ${vscode.workspace.asRelativePath(editor.document.uri)}:${editor.selection.start.line + 1})` : '';
      open(context, { name: 'newtask', compose: text ? `${text}${where}` : '' });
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
      await orch.health.ensureReady();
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
      const h = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking Claude Code, Git and GitHub CLI…' }, () => orch.health.refresh());
      const line = ({ ok, name, text }: LineArgs): string => `${ok ? '✓' : '✗'} ${name}${text ? `: ${text}` : ''}`;
      const detail = [line({ ok: h.claude.ok, name: 'Claude Code', text: h.claude.version || h.claude.error }), line({ ok: h.git.ok, name: 'Git', text: h.git.version }), line({ ok: h.gh.ok, name: 'GitHub CLI', text: h.gh.ok ? h.gh.account || h.gh.version : h.gh.error })].join('\n');
      vscode.window.showInformationMessage(h.claude.ok && h.git.ok ? 'Claudestrator is ready.' : 'Claudestrator needs attention.', { modal: true, detail });
    }),
    reg('claudestrator.showLog', () => log.show()),
    reg('claudestrator.installCli', async () => {
      const launcher = orch.background.cliLauncher();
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
      if (go) void vscode.window.showInformationMessage(await orch.background.stop());
    }),
    reg('claudestrator.refresh', async () => {
      await orch.rebuild();
      await orch.health.refresh();
      await refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void orch.rebuild())
  );

  // Ages in the tree ("5m ago") drift; refresh them now and then, while the list shows (reading every task's state
  // for a list nobody sees is not worth it), and when it shows again. The limits' "Nm ago" is in the status bar.
  const tick = setInterval(() => {
    if (treeView.visible) void (tree.cards.length && refresh());
    else void updateLimits(limitsItem, orch);
  }, 60000);
  context.subscriptions.push(
    { dispose: () => clearInterval(tick) },
    treeView.onDidChangeVisibility((e) => e.visible && void refresh())
  );

  // For integration tests and other extensions.
  return { orchestrator: orch, tree, DashboardPanel };
}

async function deactivate(): Promise<void> {
  // Agents are child processes of this window; stop them cleanly so their tasks resume from the same step. Those of
  // the background engine are not: they go on. The phone's tunnel ends with the window.
  if (orch) await orch.shutdown('VS Code closed the workspace');
}

export { activate, deactivate, statusText };
