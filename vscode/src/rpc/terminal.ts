// The terminals the dashboard opens: a step's session continued, a fix or a plan refined in a chat, services approved.
import * as vscode from 'vscode';
import * as path from 'path';
import * as view from '../../../core/src/view';
import { exists } from '../../../core/src/files';
import { taskRepos } from '../../../core/src/git';
import { SESSION_ID } from '../../../core/src/requests';
import { fixProblem, fixableCheckpoint, fixDirs, fixPrompt, fixArgs, reviewFindings, reviewFixPrompt, refinePlanPrompt } from '../../../core/src/fix';
import { settingSourcesFor } from '../../../core/src/claude-cli';
import type { RpcHandlers } from '../../../core/src/wire';
import type { Effort } from '../../../core/src/types';
import { type RpcContext } from './context';

function terminalRpc(ctx: RpcContext) {
  return {

    async $resumeTerminal({ taskId, key }: { taskId: string; key: string }) {
      const d = await view.detail(ctx.engine, taskId);
      const step = d.steps.find((s) => s.key === key);
      if (!step || !step.sessionId) throw new Error('This step has no Claude session to continue');
      // It comes from the task log, and goes on a shell's command line.
      if (!SESSION_ID.test(step.sessionId)) throw new Error('This step\'s session id is not one Claude Code makes');
      // The account the step ran under keeps its session; the one chosen now may be another (ctx-man switched it).
      const dir = step.configDir ?? ctx.orch.accounts.choice().dir;
      // Claude itself runs in the terminal, as for the sign-in, not a command line typed into a shell: each shell quotes
      // differently (PowerShell reads `"C:\Program Files\…\claude.cmd" --resume` as a string and an error). An npm shim
      // runs its target, as the agents do.
      const sessionId = step.sessionId;
      const sources = settingSourcesFor((await ctx.engine.svc.state(taskId)).source);
      await ctx.orch.terminals.open({
        kind: 'continue',
        title: `Claude · ${step.agent}${step.repo ? `@${step.repo}` : ''}`,
        taskId,
        repo: step.repo,
        command: ctx.orch.health.claudeCommand(),
        args: (settings) => ['--resume', sessionId, '--settings', settings, ...(sources ? ['--setting-sources', sources.join(',')] : [])],
        cwd: step.cwd && (await exists(step.cwd)) ? step.cwd : ctx.root,
        env: ctx.orch.accounts.terminalEnv(dir),
        icon: 'sparkle',
      });
    },

    /**
     * "Fix in chat": Claude Code in a terminal, started with the failure the task screen shows, in the repo it is in, under
     * the agents' account, with the model and effort picked on the button. The task stays where it is: you retry it there.
     */
    async $fixInChat({ taskId, model, effort }: { taskId: string; model?: string | undefined; effort?: Effort | undefined }) {
      const state = await ctx.engine.svc.state(taskId);
      const detail = await view.detail(ctx.engine, taskId);
      const context = fixableCheckpoint(state.checkpoint) ? await ctx.engine.checkpointContext(state, state.checkpoint) : null;
      const problem = fixProblem({ status: detail.status.key, error: detail.error, checkpoint: state.checkpoint, checkpointText: context ? context.text : '' });
      if (!problem) throw new Error(`${taskId} has no failure to fix right now`);
      const r = await ctx.orch.config();
      const repos = taskRepos({ workspace: ctx.root, layout: ctx.engine.layout, state, config: r.ok ? r.config : null, names: state.repos.map((x) => x.name) }).map((x) => ({ name: x.name, dir: x.dir }));
      const { cwd, addDirs } = fixDirs({ root: ctx.root, repos, problem });
      const prompt = fixPrompt({ taskId, title: detail.title, branch: detail.branch, repos, taskDir: detail.taskDir, problem });
      // Claude runs in the terminal itself, as for Continue in terminal: the prompt is an argument, never shell text.
      // A pull request's own settings (hooks, env, an MCP file) are not loaded, as for its agents.
      const sources = settingSourcesFor(state.source);
      await ctx.orch.terminals.open({
        kind: 'fix',
        title: `Fix · ${taskId}`,
        taskId,
        repo: problem.step?.repo,
        command: ctx.orch.health.claudeCommand(),
        args: (settings) => [...fixArgs({ prompt, model, effort, addDirs, settings }), ...(sources ? ['--setting-sources', sources.join(',')] : [])],
        cwd: (await exists(cwd)) ? cwd : ctx.root,
        env: ctx.orch.accounts.terminalEnv(),
        icon: 'sparkle',
      });
    },

    /**
     * "Fix in terminal" after a pull request's review: Claude Code in a worktree of the pull request at its tip (the
     * review's own is gone once it is done), told what the review found (what you left out of the post stays out), to fix
     * it on the PR's branch and push it there. You review it again after.
     */
    async $fixReview({ taskId, model, effort }: { taskId: string; model?: string | undefined; effort?: Effort | undefined }) {
      const state = await ctx.engine.svc.state(taskId);
      const pr = state.source.kind === 'pr' ? state.spec && state.spec.pr : undefined;
      if (!pr) throw new Error(`${taskId} is not the review of a pull request`);
      const dir = await ctx.engine.prFixWorktree(taskId);
      const r = await ctx.orch.config();
      const prompt = reviewFixPrompt({ taskId, pr, dir, taskDir: ctx.engine.svc.dir(taskId), findings: reviewFindings(state.review.verdicts, state.reviewOmit), noAttribution: r.ok ? r.config.policy.forbidAiAttribution : true });
      // The pull request's own settings (hooks, env, an MCP file) are not loaded, as for its reviewers.
      const sources = settingSourcesFor(state.source);
      await ctx.orch.terminals.open({
        kind: 'review-fix',
        title: `Fix review · ${taskId}`,
        taskId,
        repo: pr.repo,
        command: ctx.orch.health.claudeCommand(),
        args: (settings) => [...fixArgs({ prompt, model, effort, addDirs: [], settings }), ...(sources ? ['--setting-sources', sources.join(',')] : [])],
        cwd: dir,
        env: ctx.orch.accounts.terminalEnv(),
        icon: 'sparkle',
      });
    },

    /**
     * "Refine in terminal" on a plan that waits for your approval: the planner's own session again (it knows what it read),
     * else a new one, told to talk the plan over with you and change its file. You approve it on the task's screen after.
     */
    async $refinePlan({ taskId }: { taskId: string }) {
      const state = await ctx.engine.svc.state(taskId);
      const cp = state.checkpoint;
      if (!cp || cp.id !== 'approve-plan' || !cp.step) throw new Error(`${taskId} has no plan waiting for your approval`);
      const context = await ctx.engine.checkpointContext(state, cp);
      if (!context.file) throw new Error(`${taskId}'s plan has no file to refine`);
      const taskDir = ctx.engine.svc.dir(taskId);
      const prompt = refinePlanPrompt({ taskId, planFile: path.join(taskDir, context.file), ticketFile: path.join(taskDir, 'ticket.md') });
      const planner = cp.step.agent;
      const step = (await view.detail(ctx.engine, taskId)).steps.filter((s) => s.agent === planner && s.sessionId && SESSION_ID.test(s.sessionId)).at(-1);
      const sources = settingSourcesFor(state.source);
      const tail = sources ? ['--setting-sources', sources.join(',')] : [];
      const r = await ctx.orch.config();
      const repos = taskRepos({ workspace: ctx.root, layout: ctx.engine.layout, state, config: r.ok ? r.config : null, names: state.repos.map((x) => x.name) }).map((x) => x.dir);
      // A session is found again only from the folder it ran in, under the account it ran as.
      const resume = step && step.sessionId && step.cwd && (await exists(step.cwd)) ? { sessionId: step.sessionId, cwd: step.cwd, configDir: step.configDir } : null;
      await ctx.orch.terminals.open({
        kind: 'plan',
        title: `Plan · ${taskId}`,
        taskId,
        command: ctx.orch.health.claudeCommand(),
        args: (settings) => (resume ? [prompt, '--resume', resume.sessionId, '--settings', settings, ...tail] : [...fixArgs({ prompt, addDirs: repos, settings }), ...tail]),
        cwd: resume ? resume.cwd : ctx.root,
        env: ctx.orch.accounts.terminalEnv(resume ? (resume.configDir ?? ctx.orch.accounts.choice().dir) : undefined),
        icon: 'sparkle',
      });
    },

    async $showTerminal({ id }: { id: string }) {
      ctx.orch.terminals.show(id);
    },

    /** You read what the services would run, and let them: the next run of the checks starts them. */
    async $approveServices({ taskId }: { taskId: string }) {
      await ctx.engine.approveServices(taskId);
    },

    async $claudeTerminal() {
      await ctx.orch.claudeTerminals.open();
    },

    async $openExternal({ url }: { url: string }) {
      if (!view.isWebLink(url)) throw new Error('not a web link');
      await vscode.env.openExternal(vscode.Uri.parse(url));
    },

    async $copy({ text }: { text: string }) {
      await vscode.env.clipboard.writeText(text);
    },
  } satisfies Partial<RpcHandlers>;
}

export { terminalRpc };
