// What the dashboard asks of tasks: the composer's preview and start, a task's screen, its runs, answers and files,
// and the tasks of other machines.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as view from '../../../core/src/view';
import { exists } from '../../../core/src/files';
import { outline } from '../../../core/src/pipeline';
import { flowOf } from '../../../core/src/flow';
import { taskRepos, taskDiff } from '../../../core/src/git';
import { latestPlan } from '../../../core/src/machine';
import { appliesChanges, needsYes } from '../../../core/src/protocol';
import { openable } from '../../../core/src/requests';
import { fixProblem } from '../../../core/src/fix';
import { readIntent } from '../../../core/src/handoff-intent';
import { reconcileHandoff, type Receiver } from '../../../core/src/handoff-send';
import { startReviews } from '../../../core/src/review-links';
import { handOverTask, moveTask, offerTaskOf } from '../../../core/src/handoff-task';
import { sshPipe, sshReceiver } from '../../../core/src/handoff-ssh';
import type { Engine } from '../../../core/src/engine';
import type { ComposerArgs, Preview, Rpc, RpcHandlers, TaskScreen } from '../../../core/src/wire';
import { type RpcContext, type Question, askModal } from './context';

function taskRpc(ctx: RpcContext) {

  // ---------- other machines ----------

  const machines = () => {
    if (!ctx.orch.machines) throw new Error('This app reaches no other machine');
    return ctx.orch.machines;
  };

  /** The other machine as ssh reaches it, for a handoff. */
  const receiverOf = (name: string): Receiver => {
    const m = machines();
    return sshReceiver({ machine: m.config(name), ssh: m.ssh, pipe: sshPipe() });
  };

  /**
   * A handoff left half done (the link dropped before the other machine's answer was known) is asked about again: the
   * machine says whether the task came in, and the task is handed over or kept. Returns the machine still not heard from, or null.
   */
  const settleHandoff = async (taskId: string): Promise<string | null> => {
    const dir = ctx.engine.svc.dir(taskId);
    const intent = await readIntent(dir);
    if (!intent) return null;
    try {
      // Busy: it is on its way now, from here or from another window, which settles it.
      if ((await reconcileHandoff({ taskId, store: ctx.engine.svc, receiver: receiverOf(intent.to) })).status === 'busy') return null;
    } catch {
      // That machine is not configured now, or not reachable: still pending.
    }
    return (await readIntent(dir))?.to ?? null;
  };

  /** Where a path the page sends may lead: the workspace, the configured repos, and the files the config comes from. */
  const openableRoots = async (): Promise<string[]> => {
    const r = await ctx.orch.config();
    if (!r.ok) return [ctx.root];
    return [ctx.root, ...Object.values(r.config.repos).map((repo) => path.resolve(ctx.root, repo.path)), ...r.config.sources];
  };

  /** Agents can run, or you said to create the task anyway; throws when you did not. */
  const ensureClaude = async (): Promise<void> => {
    await ctx.orch.health.ensureReady();
    const health = ctx.orch.health.current;
    if (health && health.claude.ok) return;
    const problem = (health && health.claude.error) || 'Claude Code CLI was not found';
    const go = await ctx.confirm({ message: `${problem}, so agents cannot run.`, detail: 'Install or update Claude Code, or set its path in Claudestrator → Settings. The task is created either way and you can run it later.', action: 'Create Task Anyway' });
    if (!go) throw Object.assign(new Error(problem), { code: 'cancelled' });
  };

  const rpc = {

    // ---------- tasks ----------

    async $preview(p: ComposerArgs): Promise<Preview> {
      const r = await ctx.engine.preview(p);
      return r.ok && !r.empty ? { ...r, outline: outline(r.pipeline, { pr: r.source.kind === 'pr' }) } : r;
    },

    async $start({ awake, later, ...p }: Rpc['start']['params']) {
      if (!later) await ensureClaude();
      const r = await ctx.engine.start(p);
      if (!later) ctx.engine.launch(r.taskId);
      if (awake) ctx.orch.setAwake(r.taskId, awake);
      return r;
    },

    async $startBranches() {
      return ctx.engine.startBranches();
    },

    async $startReviews(p: Rpc['startReviews']['params']) {
      await ensureClaude();
      return startReviews({
        ...p,
        start: async (args) => {
          const r = await ctx.engine.start(args);
          // One left be (`once`) is not run again.
          if (!r.skipped) ctx.engine.launch(r.taskId);
          return r;
        },
      });
    },

    async $machineAnswer({ machine, taskId, option }: Rpc['machineAnswer']['params']) {
      const m = machines();
      const task = m.list().find((x) => x.name === machine)?.tasks.find((t) => t.taskId === taskId);
      // A push, its PRs, a review on a PR or a Jira comment goes out from that machine, or an agent's changes go into the
      // repos' settings there: said first, as the command line does.
      const asked = task && task.checkpoint && needsYes(task.checkpoint.id, option) ? task.checkpoint : null;
      if (asked) {
        const applies = appliesChanges(asked.id, option);
        const yes = applies ? 'Apply' : 'Send';
        const go = await vscode.window.showWarningMessage(`${option} on ${machine}: ${taskId} ${applies ? "writes an agent's changes into the repos' settings there" : 'sends this out'}.`, { modal: true, detail: asked.text.slice(0, 2000) }, yes);
        if (go !== yes) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
      }
      await m.answer({ machine, taskId, option, ...(asked && { at: asked.at, confirmed: true }) });
    },

    async $machineStop({ machine, taskId }: Rpc['machineStop']['params']) {
      await machines().stop(machine, taskId);
    },

    async $machineResume({ machine, taskId }: Rpc['machineResume']['params']) {
      await machines().resume(machine, taskId);
    },

    async $machineTake({ machine, taskId }: Rpc['machineTake']['params']) {
      const go = await ctx.confirm({
        message: `Bring ${taskId} here from ${machine}?`,
        detail: 'It is stopped there, and comes here with its history and its branches, the work not committed yet saved as a commit. One that ran goes on here. It can no longer be run there.',
        action: 'Bring Here',
      });
      if (!go) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
      return ctx.orch.offers.bringHere({ machine, taskId });
    },

    async $handoffTask({ taskId, machine }: Rpc['handoffTask']['params']) {
      const receiver = receiverOf(machine);
      const go = await ctx.confirm({
        message: `Hand ${taskId} to ${machine}?`,
        detail: 'The task goes there with its history and its branches, the work not committed yet saved as a commit. If it runs now, it is stopped first, and its step starts again there; a question it waits at is asked there. It can no longer be run from this machine.',
        action: 'Hand Over',
      });
      if (!go) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
      // A task of a replaced engine (the workspace folder changed) still runs there.
      const engine = ctx.orch.engineOf(taskId) ?? ctx.engine;
      return moveTask({
        taskId,
        engine,
        to: machine,
        send: async () => handOverTask({ taskId, store: engine.svc, config: await engine.config(), layout: engine.layout, workspace: engine.workspace, machine: os.hostname(), to: machine, receiver }),
        resumeThere: () => machines().resume(machine, taskId),
      });
    },

    async $setAwake({ taskId, awake }: Rpc['setAwake']['params']) {
      ctx.orch.setAwake(taskId, awake ?? null);
    },

    async $task({ taskId }: { taskId: string }): Promise<TaskScreen> {
      const engine = ctx.engine;
      const handoffPending = ctx.orch.machines ? await settleHandoff(taskId) : null;
      // Deleted from the sidebar, another window or the CLI while its screen was open: the page goes home.
      if (!(await engine.svc.exists(taskId))) throw Object.assign(new Error(`${taskId} was deleted`), { code: 'no_task' });
      const state = await engine.svc.state(taskId);
      const detail = await view.detail(engine, taskId);
      const planFile = latestPlan(state);
      const context = state.checkpoint ? await engine.checkpointContext(state, state.checkpoint) : null;
      const problem = fixProblem({ status: detail.status.key, error: detail.error, checkpoint: state.checkpoint, checkpointText: context ? context.text : '' });
      // Its screen in view: a finished task's result is no longer new (the page reads this again as the task changes).
      if (state.status === 'done' && ctx.view.visible) engine.seen.see(taskId, state.updatedAt);
      return {
        ...detail,
        unseen: false,
        ...(state.checkpoint && context && { checkpointContext: context, checkpointFull: state.checkpoint }),
        fix: problem ? problem.source : null,
        ticket: await engine.svc.readArtifact(taskId, 'ticket.md'),
        planText: planFile ? await engine.svc.readArtifact(taskId, planFile) : '',
        pipelineEdit: await ctx.pipelineEdit(state),
        flow: flowOf(state),
        awake: ctx.orch.health.keepAwake.of(taskId),
        terminals: ctx.orch.terminals.list(taskId),
        handoffPending,
        // Also those of the background engine's agents.
        permissions: ctx.orch.pendingPermissions().filter((p) => p.taskId === taskId),
      };
    },

    async $editPipeline({ taskId, names }: { taskId: string; names: string[] }) {
      return ctx.engine.editPipeline(taskId, names);
    },

    async $transcript({ taskId, key }: { taskId: string; key: string }) {
      return await ctx.engine.svc.readTranscript({ taskId, key });
    },

    async $run({ taskId }: { taskId: string }) {
      await ctx.orch.health.ensureReady();
      await ctx.engine.resume(taskId);
    },

    async $stop({ taskId }: { taskId: string }) {
      // A task of a replaced engine (the workspace folder changed) still runs there.
      await (ctx.orch.engineOf(taskId) ?? ctx.engine).stop(taskId);
    },

    async $useWorktree({ taskId, bases }: Rpc['useWorktree']['params']) {
      await ctx.orch.health.ensureReady();
      await ctx.engine.useWorktree(taskId, bases);
    },

    async $repoStarts({ taskId }: Rpc['repoStarts']['params']) {
      return ctx.engine.repoStarts(taskId);
    },

    async $answer({ taskId, checkpointId, option, feedback, at, omit, pr, model }: Rpc['answer']['params']) {
      await ctx.orch.health.ensureReady();
      // The page is the person's own: its button is the yes. The phone's page reaches this only after the server asked
      // for `confirmed` (core/src/remote/server.ts), and the engine refuses a publishing answer without it for every other caller.
      await ctx.engine.answer({ taskId, checkpointId, option, args: { feedback, at, omit, pr, model, confirmed: true } });
    },

    async $fileDiff({ taskId, ...of }: Rpc['fileDiff']['params']) {
      return ctx.engine.fileDiff(taskId, of);
    },

    async $postReport({ taskId }: { taskId: string }) {
      await ctx.orch.health.ensureReady();
      return ctx.engine.postReport(taskId);
    },

    async $retryComment({ taskId, seq }: { taskId: string; seq: number }) {
      await ctx.orch.health.ensureReady();
      return ctx.engine.retryComment(taskId, seq);
    },

    async $message({ taskId, text, key }: Rpc['message']['params']) {
      await ctx.orch.sendMessage(taskId, { text, ...(key !== undefined && { key }) });
    },

    async $permission({ requestId, allow, message }: Rpc['permission']['params']) {
      if (!(await ctx.orch.permissionReply({ requestId, allow, message }))) throw new Error('That request is no longer waiting');
    },

    async $openFile({ taskId, file, preview }: { taskId?: string; file: string; preview?: boolean }): Promise<unknown> {
      const abs = taskId ? ctx.engine.svc.artifactFile(taskId, file) : file;
      if (!taskId && !(await openable(abs, await openableRoots()))) throw new Error(`${file} is outside the workspace and its repos; open it yourself if you need it`);
      if (!(await exists(abs))) throw new Error(`${path.basename(abs)} does not exist (yet)`);
      const uri = vscode.Uri.file(abs);
      // An attached file may be a picture: the editor picks what shows it.
      if (taskId && file.startsWith('files/')) return vscode.commands.executeCommand('vscode.open', uri, { viewColumn: vscode.ViewColumn.Beside, preview: true });
      // An agent's report that would load images from the web opens as text: the preview would fetch them.
      if (preview && abs.endsWith('.md')) {
        if (!view.loadsRemote(await fs.promises.readFile(abs, 'utf8').catch(() => ''))) return vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
        vscode.window.setStatusBarMessage(`${path.basename(abs)} links images on the web: opened as text, so viewing it loads none`, 8000);
      }
      const doc = await vscode.workspace.openTextDocument(uri);
      if (abs.endsWith('.patch') || abs.endsWith('.diff')) await vscode.languages.setTextDocumentLanguage(doc, 'diff');
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
      return undefined;
    },

    /** The task's current combined diff, freshly computed, in a diff-highlighted editor. */
    async $openDiff({ taskId }: { taskId: string }) {
      const engine = ctx.engine;
      const state = await engine.svc.state(taskId);
      if (!state.repos.length) throw new Error('No repos have changes yet');
      const r = await ctx.orch.config();
      const diff = await taskDiff(taskRepos({ workspace: ctx.root, layout: ctx.engine.layout, state, config: r.ok ? r.config : null, names: state.repos.map((x) => x.name) }));
      await engine.svc.writeArtifact(taskId, 'diff.patch', diff.text);
      await rpc.$openFile({ taskId, file: 'diff.patch' });
    },

    async $openRepo({ taskId, repo }: { taskId: string; repo: string }) {
      const state = await ctx.engine.svc.state(taskId);
      const r = await ctx.orch.config();
      const [tr] = taskRepos({ workspace: ctx.root, layout: ctx.engine.layout, state, config: r.ok ? r.config : null, names: [repo] });
      await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(tr!.dir));
    },

    async $revealTask({ taskId }: { taskId: string }) {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(ctx.engine.svc.dir(taskId), 'events.ndjson')));
    },

    async $deleteTask({ taskId, confirmed }: Rpc['deleteTask']['params']) {
      // The phone's page asked in its own dialog: the server lets the request through only with that yes.
      return deleteTask({ engine: ctx.engine, taskId, confirm: confirmed === true ? async () => true : (q) => ctx.confirm(q) });
    },

    async $offerTask({ taskId }: Rpc['offerTask']['params']) {
      const engine = ctx.orch.engineOf(taskId) ?? ctx.engine;
      const to = (await engine.svc.state(taskId)).cameFrom;
      if (!to) throw new Error(`${taskId} was started here: there is no machine to return it to`);
      await offerTaskOf({ engine, taskId, to, machine: os.hostname() });
      return { to };
    },

    async $cleanup({ taskId }: { taskId: string }) {
      const r = await ctx.engine.cleanup(taskId, false);
      const kept = r.filter((x) => x.status === 'kept');
      if (kept.length) {
        const force = await vscode.window.showWarningMessage(`${kept.map((k) => k.repo).join(', ')}: the worktree has uncommitted work.`, { modal: true, detail: kept.map((k) => k.error).join('\n') }, 'Remove Anyway');
        if (force) return ctx.engine.cleanup(taskId, true);
      }
      return r;
    },
  } satisfies Partial<RpcHandlers>;
  return rpc;
}

/**
 * Deletes a task once `confirm` says yes (the editor's modal, unless the phone asked already), with its worktrees when
 * they hold no uncommitted work.
 */
async function deleteTask({ engine, taskId, confirm = askModal }: { engine: Engine; taskId: string; confirm?: (q: Question) => Promise<boolean> }): Promise<{ deleted: boolean }> {
  const state = await engine.svc.state(taskId);
  // A pull request is reviewed in a worktree of the task's own in any git mode.
  const worktrees = (state.gitMode === 'worktree' || state.source.kind === 'pr') && state.repos.length;
  const yes = await confirm({
    message: `Delete task ${taskId}?`,
    detail: `This removes ${engine.svc.dir(taskId)} (its log, plan, reports and transcripts). Branches and commits in your repos stay.${worktrees ? ' Its worktrees are removed too, if they have no uncommitted work.' : ''}`,
    action: 'Delete',
  });
  if (!yes) return { deleted: false };
  if ((await engine.svc.runsElsewhere(taskId)) !== null) throw new Error(`${taskId} runs in another VS Code window; stop it there first`);
  // Stopped first, and its run ended: a worktree is never removed under an agent that still works in it.
  if (engine.isRunning(taskId)) {
    await engine.stop(taskId);
    await engine.settled(taskId);
  }
  if (worktrees) await engine.cleanup(taskId, false);
  await engine.remove(taskId);
  return { deleted: true };
}

export { taskRpc, deleteTask };
