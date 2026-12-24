// The questions a task puts to the user (a plan to approve, a push to confirm, checks that failed): what the user needs
// to see to decide one, and the answer, which the engine takes only as the user's own where it sends something out.
import * as fs from 'fs';
import * as path from 'path';
import { publishes } from './protocol';
import { branchName, latestPlan, onlyHumanFindings, reviewedVerdicts, sameStep } from './machine';
import { isInstructionsOnly } from './protected';
import { AS_TEXT, pushBase, taskRepos } from './git';
import { inGitMetadata } from './guard';
import { placeFindings, postPreview, type ReviewPost } from './review';
import { scanDiff } from './secrets';
import { openSubtasks } from './engine-intake';
import { EngineError } from './errors';
import { wideningText } from './widen';
import type { TaskService, DispatchResult } from './store';
import { checksOf, gateTries } from './gates';
import { cutPatch, splitPatch } from './patch';
import { openingTitle, prSummary } from './pr';
import type { CheckpointContext, CommentResult, FilePatch, PendingService } from './wire';
import type { Checkpoint, Config, EventBody, EventOf, PrWish, Spec, TaskGroup, TaskState } from './types';
import type { StateLayout } from './state';

/**
 * An answer's words, the question it answers (`at`), and for a review's post the findings left out. `confirmed` is the
 * user's own yes to an answer that sends something out (a push, a review on a PR, a Jira comment): only the path a
 * person acts on sets it, never a script, an agent or a request that was not asked of the user.
 */
export interface AnswerArgs {
  feedback?: string | undefined;
  at?: string | undefined;
  omit?: string[] | undefined;
  /** With a push: how its PRs open. */
  pr?: PrWish | undefined;
  /** With another try at red checks: the model its agent goes on with, from here to the task's end. */
  model?: string | undefined;
  confirmed?: boolean | undefined;
}

/** What the checkpoints read of the engine. */
export interface CheckpointsContext {
  readonly workspace: string;
  readonly layout: StateLayout;
  readonly svc: TaskService;
  /** The services a task's checks wait for your approval of, by task. */
  readonly serviceWaits: Map<string, PendingService[]>;
  /** A question's context per task (a push's, a review's), with the question it was made for (`id`, `at`). */
  readonly questionContext: Map<string, { id: string; at: string; value: CheckpointContext }>;
  config(): Promise<Config>;
  dispatch(taskId: string, body: EventBody): Promise<Extract<DispatchResult, { ok: true }>>;
  applyProposed(s: TaskState): Promise<void>;
  comment(s: TaskState, text: string, what?: string): Promise<CommentResult>;
  reviewToPost(s: TaskState, config: Config): Promise<ReviewPost>;
  launch(taskId: string): void;
  splitTicket(s: TaskState, spec: Spec): Promise<{ group: TaskGroup; children: string[] } | null>;
}

export class Checkpoints {
  constructor(private readonly ctx: CheckpointsContext) {}

  /**
   * Answers the open question. With `at` (when the question you saw was asked) it answers that one only: a page that
   * had not caught up with a new plan must not approve one you never read.
   */
  async answer(taskId: string, checkpointId: string, option: string, { feedback, at, omit, pr, model, confirmed = false }: AnswerArgs = {}): Promise<void> {
    let s = await this.ctx.svc.state(taskId);
    // What goes out of this machine is the user's to say: an answer that is not marked as theirs is refused, not applied.
    if (!confirmed && (publishes(checkpointId, option) || (s.checkpoint && publishes(s.checkpoint.id, option)))) {
      throw new EngineError(checkpointId === 'post-review' ? 'post_not_confirmed' : 'push_not_confirmed', `"${option}" sends something out of this machine, so only you may give it: confirm it where you see the question`);
    }
    if (at !== undefined && s.checkpoint && s.checkpoint.at !== at) throw new EngineError('stale_checkpoint', 'The question changed since this page showed it (a new plan, say): look at it again and answer that one');
    // The changes go into the repos before the answer is recorded: one that cannot be written leaves the question open.
    if (checkpointId === 'protected-changes' && option === 'apply' && s.checkpoint && s.checkpoint.id === checkpointId) await this.ctx.applyProposed(s);
    // The ticket's sub-tasks become tasks once you ask for them; none that can is no answer to record.
    let split: { group: TaskGroup; children: string[] } | null = null;
    if (checkpointId === 'split' && option !== 'continue' && s.checkpoint && s.checkpoint.id === 'split' && !s.children && s.spec) {
      split = await this.ctx.splitTicket(s, s.spec);
      if (!split) throw new EngineError('split_failed', 'None of the sub-tasks became a task (the log says why): work on this ticket alone, or try again');
    }
    if (s.status === 'stopped' && s.checkpoint) s = (await this.ctx.dispatch(taskId, { type: 'resumed' })).state;
    const r = await this.ctx.dispatch(taskId, { type: 'checkpoint_answered', id: checkpointId, option, ...(feedback && { feedback }), ...(checkpointId === 'post-review' && omit && omit.length && { omit }), ...(split && { split }), ...(checkpointId === 'confirm-push' && publishes(checkpointId, option) && pr && { pr }), ...(checkpointId === 'gate-failure' && option === 'retry' && model && { model }) });
    if (option === 'approve-post') {
      const ctx = await this.context(s, s.checkpoint);
      // Posted while the task goes on; how it went is in the task's log (`comment` never rejects).
      void this.ctx.comment(r.state, `Plan approved.\n\n${(ctx.text || '').slice(0, 20000)}`, 'plan');
    }
    if (r.state.status === 'active') this.ctx.launch(taskId);
  }

  /** What a human needs to decide a checkpoint: `{ format: 'markdown'|'log', text, files? }`. */
  async context(s: TaskState, cp: Checkpoint | null): Promise<CheckpointContext> {
    if (!cp) return { format: 'markdown', text: '' };
    const read = async (rel?: string): Promise<string> => (rel ? this.ctx.svc.readArtifact(s.taskId, rel) : '');
    switch (cp.id) {
      case 'approve-step': {
        // What the step wrote this round (each repo's, for a per-repo step), under what the scenario asks you to look at.
        const step = cp.step!;
        const ask = s.pipeline.stages[step.stage]!.approve?.text;
        // After a Parallel: every member's report.
        const group = s.pipeline.stages[step.stage]!.group;
        const agents = group === undefined ? [step.agent] : s.pipeline.stages.filter((st) => st.group === group).map((st) => st.agent);
        // A step run again ("Run it again") counts with its latest report only.
        const mine = s.artifacts.filter((a, i, all) => agents.includes(a.agent) && a.round === s.review.round && !all.slice(i + 1).some((b) => b.agent === a.agent && b.repo === a.repo && b.round === a.round));
        const texts = await Promise.all(mine.map((a) => read(a.path)));
        const last = mine[mine.length - 1];
        return { format: 'markdown', text: `${ask ? `**${ask}**\n\n` : ''}${texts.join('\n\n---\n\n')}`, ...(last && { file: last.path }) };
      }
      case 'approve-plan': {
        const plan = latestPlan(s);
        return { format: 'markdown', text: await read(plan), file: plan };
      }
      case 'review-limit': {
        const yours = onlyHumanFindings(s.review.verdicts, s.pipeline.reviewLoop);
        return {
          format: 'markdown',
          text: (await Promise.all(s.artifacts.filter((a) => a.output === 'verdict' && a.round === s.review.round).map((a) => read(a.path)))).join('\n\n---\n\n'),
          ...(yours && { humanFiles: yours }),
        };
      }
      case 'protected-changes': {
        const config = await this.ctx.config();
        const changes = await Promise.all(
          (s.proposed ?? []).map(async (c) => {
            const repo = taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: s, config, names: [c.repo] })[0];
            const before = repo ? await fs.promises.readFile(path.join(repo.dir, ...c.file.split('/')), 'utf8').catch(() => null) : null;
            return { repo: c.repo, file: c.file, before, after: c.artifact ? await read(c.artifact) : null, instructionsOnly: isInstructionsOnly(c.file) };
          })
        );
        return { format: 'markdown', text: '', protectedChanges: changes, canApply: config.policy.protectedChanges !== 'off' };
      }
      case 'split':
        // Before your answer, the sub-tasks it may split into; in logs from before that question, the tasks they became.
        if (s.children) return { format: 'markdown', text: '', children: s.children };
        return { format: 'markdown', text: '', subtasks: s.spec ? openSubtasks(s.source, s.spec).map(({ key, summary, type }) => ({ key, summary, type })) : [] };
      case 'gate-failure': {
        const events = await this.ctx.svc.events(s.taskId);
        const step = cp.step!;
        // Of the step's last run only: a retry starts its tries anew.
        const from = events.map((e) => e.type === 'stage_started' && sameStep(e, step)).lastIndexOf(true);
        const gates = events.slice(from + 1).filter((e): e is EventOf<'gates_ran'> => e.type === 'gates_ran' && sameStep(e, step));
        const g = gates[gates.length - 1];
        const report = s.artifacts.filter((a) => sameStep(a, step)).pop();
        const services = this.ctx.serviceWaits.get(s.taskId);
        return { format: 'log', text: g ? g.summary : cp.reason || '', tries: gateTries(gates), maxTries: (await this.ctx.config()).limits.gateAttempts, says: await read(report?.path), ...(services && services.length && { services }) };
      }
      case 'confirm-push': {
        // Several git calls per repo, asked again on every refresh of the task screen; nothing they read changes while
        // the same question is open.
        const hit = this.#asked(s.taskId, cp);
        if (hit) return hit;
        const config = await this.ctx.config();
        const parts: string[] = [];
        const repos: { name: string; branch: string | null; base: string; files: number; dir: string }[] = [];
        const secrets: NonNullable<CheckpointContext['secrets']> = [];
        const hooks: NonNullable<CheckpointContext['hooks']> = [];
        const changes: NonNullable<CheckpointContext['changes']> = [];
        const branch = branchName(s) as string;
        for (const r of taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: s, config, names: s.repos.map((x) => x.name) })) {
          // What will be pushed is the task branch, whatever is checked out now.
          const from = await pushBase({ repo: r, state: s, branch });
          const files = await r.git.branchChanges(from, branch);
          const range = `${await r.git.baseRef(from, branch)}..${branch}`;
          const log = await r.git.git('--no-pager', 'log', '--stat', '--format=%h %s', range);
          repos.push({ name: r.name, branch, base: r.target, files: files.length, dir: r.dir });
          changes.push(...(await r.git.filesIn(range)).map((f) => ({ repo: r.name, ...f })));
          parts.push(`${r.name} (${branch} → ${r.target})\n${log.stdout.trim() || 'no commits'}`);
          // What the push would publish: a credential an agent wrote, or a hook that runs when you use git here.
          const hooksAt = await r.git.hooksDir();
          const relHooks = hooksAt && !inGitMetadata(hooksAt) ? path.relative(r.dir, hooksAt).split(path.sep).join('/') : undefined;
          const scan = scanDiff((await r.git.git('--no-pager', 'diff', ...AS_TEXT, '--no-color', range)).stdout, { hooksDir: relHooks && !relHooks.startsWith('..') ? relHooks : undefined });
          secrets.push(...scan.secrets.map((f) => ({ repo: r.name, ...f })));
          hooks.push(...scan.hooks.map((file) => ({ repo: r.name, file })));
        }
        // A pull request's fixes go to it: none opens.
        const opens = s.spec && s.spec.pr ? null : { title: openingTitle(s, config.policy.forbidAiAttribution), summary: await prSummary(this.ctx.svc.dir(s.taskId), s), draftOnly: config.policy.draftPrsOnly };
        const checks = checksOf((await this.ctx.svc.events(s.taskId)).flatMap((e) => (e.type === 'gates_ran' ? [e.summary] : [])));
        const value: CheckpointContext = { format: 'log', text: parts.join('\n\n'), repos, changes, ...(checks.length && { checks }), ...(opens && { pr: opens }), ...(secrets.length && { secrets }), ...(hooks.length && { hooks }), ...(s.forUser?.length && { forUser: s.forUser }), ...(s.widened && { widened: wideningText(s.widened) }) };
        this.ctx.questionContext.set(s.taskId, { id: cp.id, at: cp.at, value });
        return value;
      }
      case 'post-review': {
        // The review's diff, read and parsed for its lines twice (the post and where each finding goes), on every
        // refresh of the task screen; neither changes while the same question is open.
        const hit = this.#asked(s.taskId, cp);
        if (hit) return hit;
        const config = await this.ctx.config();
        const pr = s.spec!.pr!;
        const post = await this.ctx.reviewToPost(s, config);
        const diff = await this.#reviewed(s);
        // Each finding where it would go, for you to leave any out before it does.
        const items = placeFindings({ verdicts: reviewedVerdicts(s), diff, repo: pr.repo, dir: this.ctx.layout.worktree(s.taskId, pr.repo) }).map((i) => ({
          id: i.id,
          agent: i.agent,
          severity: i.finding.severity,
          problem: i.finding.problem,
          ...(i.finding.fix && { fix: i.finding.fix }),
          ...(i.path && { path: i.path }),
          ...(i.finding.line !== undefined && { line: i.finding.line }),
          // One comment has no line comments.
          inline: i.inline && !post.single,
        }));
        const value: CheckpointContext = { format: 'markdown', text: postPreview(post, pr.url), changes: splitPatch(diff).map(({ patch: _patch, ...f }) => ({ repo: pr.repo, ...f })), review: { url: pr.url, repo: pr.repo, head: pr.head, items, ...(post.single && { single: true as const }) } };
        this.ctx.questionContext.set(s.taskId, { id: cp.id, at: cp.at, value });
        return value;
      }
      case 'agent-failure':
      case 'hook-failure':
        return { format: 'log', text: cp.reason || '' };
      default: {
        const unhandled: never = cp.id;
        return { format: 'log', text: `unknown question ${unhandled as string}` };
      }
    }
  }

  /** One file's part of the change the task asks about: what a push would send of it, or what the reviewers read. */
  async fileDiff(taskId: string, { repo, file }: { repo: string; file: string }): Promise<FilePatch> {
    const s = await this.ctx.svc.state(taskId);
    if (s.checkpoint?.id === 'post-review') {
      const change = splitPatch(await this.#reviewed(s)).find((f) => f.path === file);
      return cutPatch(change?.patch ?? '');
    }
    const [r] = s.checkpoint?.id === 'confirm-push' && s.repos.some((x) => x.name === repo) ? taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: s, config: await this.ctx.config(), names: [repo] }) : [];
    if (!r) throw new EngineError('stale_checkpoint', 'The task no longer asks about this change');
    const branch = branchName(s) as string;
    const range = `${await r.git.baseRef(await pushBase({ repo: r, state: s, branch }), branch)}..${branch}`;
    const change = (await r.git.filesIn(range)).find((f) => f.path === file);
    return change ? r.git.filePatch(range, change) : { patch: '', cut: false };
  }

  /** The diff the reviewers of the last round read. */
  #reviewed(s: TaskState): Promise<string> {
    return this.ctx.svc.readArtifact(s.taskId, `reviews/r${s.review.round}/diff.patch`).catch(() => '');
  }

  /** The context made for this very question, if it was. */
  #asked(taskId: string, cp: Checkpoint): CheckpointContext | null {
    const hit = this.ctx.questionContext.get(taskId);
    return hit && hit.id === cp.id && hit.at === cp.at ? hit.value : null;
  }
}
