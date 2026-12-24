// What the reviewers of a task read, and what a pull request's review would post: the diff of a round, a pull request's
// code in a worktree of its own, the checks that were still red.
import * as fs from 'fs';
import * as path from 'path';
import { exists } from './files';
import { prRef, prFetchRef } from './forge';
import { AS_TEXT, GitRepo, OWNER_KEY, SLOW_GIT_MS, taskDiff, taskRepos } from './git';
import { lastJsonBlock } from './prompt';
import { branchName, fixesPushed, reviewedVerdicts } from './machine';
import { onRepos } from './pipeline';
import { mergedFindings } from './review-rules';
import { reviewPost, summaryPost, type ReviewPost, type RoundCount } from './review';
import { redact, secretValues } from './secrets';
import { EngineError } from './errors';
import type { TaskService } from './store';
import type { TaskWorktree } from './worktree-setup';
import type { Config, EventOf, Finding, Source, Step, TaskState } from './types';
import type { StateLayout } from './state';

/** The repo's files of credentials whose values its review must never carry. */
const SECRET_FILES = ['.env', '.env.local', '.env.production', 'keystore.properties'];

/** What the review inputs read of the engine. */
export interface ReviewContext {
  readonly workspace: string;
  readonly layout: StateLayout;
  readonly svc: TaskService;
  /** The review diffs being collected, by task and file: the reviewers of a Parallel share one. */
  readonly reviewDiffs: Map<string, Promise<{ path: string; empty: boolean }>>;
  /** Gives a task's worktree of a repo what git does not hold (`repos.<name>.worktree`), until its setup went through. */
  setUpWorktree(worktree: TaskWorktree): Promise<void>;
}

export class ReviewInputs {
  constructor(private readonly ctx: ReviewContext) {}

  /**
   * The checks you went on past while still red, each as it last ran: the reviewer reads a diff, and a failing test
   * the tester wrote for a bug (a bug it may not fix) shows there only as a test, not as red.
   */
  async redChecks(s: TaskState): Promise<string | null> {
    const events = await this.ctx.svc.events(s.taskId);
    const last = (step: Step): EventOf<'gates_ran'> | undefined =>
      events.filter((e): e is EventOf<'gates_ran'> => e.type === 'gates_ran' && e.agent === step.agent && (e.repo ?? undefined) === step.repo).pop();
    const red = s.gateFailures.map(last).filter((e): e is EventOf<'gates_ran'> => Boolean(e && e.status === 'fail'));
    return red.length ? [...new Set(red.map((e) => e.summary))].join('\n') : null;
  }

  /**
   * The diff the reviewers of this round read, written to `reviews/r<round>/diff.patch`. The reviewers of a Parallel
   * start at once: they share the one collected for the first of them, not each collect and write it again.
   */
  async reviewDiff(s: TaskState, config: Config): Promise<{ path: string; empty: boolean }> {
    const rel = `reviews/r${s.review.round}/diff.patch`;
    const key = `${s.taskId}/${rel}`;
    const running = this.ctx.reviewDiffs.get(key);
    if (running) return running;
    const collect = (async () => {
      const diff = s.spec && s.spec.pr ? await this.prDiff(s, config) : await taskDiff(taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: s, config, names: s.repos.map((r) => r.name) }));
      return { path: await this.ctx.svc.writeArtifact(s.taskId, rel, diff.text), empty: diff.empty };
    })();
    this.ctx.reviewDiffs.set(key, collect);
    try {
      return await collect;
    } finally {
      // Collected again by a later review of the round (one run again), which reads the repos as they are then.
      this.ctx.reviewDiffs.delete(key);
    }
  }

  /**
   * A pull request's code at the commit the task read, in a worktree of its own (your checkout stays as it is), and its
   * diff against where its branch left the one it merges into: what its reviewers read. Fetched once; a reviewer run
   * again finds the worktree there. A pull request with new commits since is reviewed as it was read: its comments go on
   * that commit. Once a fix round changed the worktree, the diff is of its files as they are now.
   */
  async prDiff(s: TaskState, config: Config): Promise<{ text: string; empty: boolean }> {
    const { pr, src, main, fetch } = this.#prRepo(s, config);
    const baseTip = await fetch(pr.base);
    const { sha, here, branch } = await this.#checkout(s, config);
    // GitLab says where its diff starts; elsewhere it is where the branch left the one it merges into.
    const known = pr.baseSha && (await main.git('rev-parse', '--verify', '--quiet', `${pr.baseSha}^{commit}`)).stdout.trim();
    const from = known || (await main.git('merge-base', baseTip, sha)).stdout.trim() || baseTip;
    if (branch) {
      const text = await here.patchFrom(from);
      return { text: `################ ${pr.repo} (${prRef(src)}: ${pr.head} → ${pr.base}, at ${sha.slice(0, 12)}, with this task's fixes)\n${text}`, empty: !text.trim() };
    }
    const diff = await here.git('--no-pager', 'diff', ...AS_TEXT, '--no-color', from, sha);
    if (diff.code !== 0) throw new EngineError('pr_diff_failed', `${pr.repo}: the diff of ${prRef(src)} could not be read: ${diff.stderr.trim()}`);
    return { text: `################ ${pr.repo} (${prRef(src)}: ${pr.head} → ${pr.base}, at ${sha.slice(0, 12)})\n${diff.stdout}`, empty: !diff.stdout.trim() };
  }

  /**
   * The worktree a pull request's review works in, made at the commit the task read. A review that fixes what it finds
   * (its scenario has a step that changes code) has it on the task's own branch, kept as it is once there: the fixes
   * of its rounds are in it. One only reviewed has it detached, made again when it is elsewhere.
   */
  async #checkout(s: TaskState, config: Config): Promise<{ sha: string; here: GitRepo; branch: string | null }> {
    const { pr, src, main, dir, fetch } = this.#prRepo(s, config);
    const branch = s.pipeline.stages.some(onRepos) ? branchName(s) : null;
    const here = new GitRepo(dir);
    if (branch && (await exists(dir)) && (await here.branch()) === branch) {
      await this.ctx.setUpWorktree({ state: s, config, repo: pr.repo, made: false });
      return { sha: (await here.git('rev-parse', 'HEAD')).stdout.trim(), here, branch };
    }
    await fetch(prFetchRef(src, pr));
    const sha = (await main.git('rev-parse', '--verify', '--quiet', `${pr.headSha}^{commit}`)).stdout.trim();
    if (!sha) throw new EngineError('pr_moved', `${prRef(src)} no longer has the commit ${pr.headSha.slice(0, 12)} it had when the task read it (force-pushed?): start its review again`);
    if (!branch && (await exists(dir)) && (await here.git('rev-parse', 'HEAD')).stdout.trim() === sha) return { sha, here, branch };
    if (await exists(dir)) await main.git('worktree', 'remove', '--force', dir);
    // The branch is this task's: there already, it holds what an earlier run of the task committed on it.
    const args = !branch ? ['--detach', dir, sha] : (await main.hasBranch(branch)) ? [dir, branch] : ['-b', branch, dir, sha];
    const add = await main.gitWith({ timeoutMs: SLOW_GIT_MS }, 'worktree', 'add', ...args);
    if (add.code !== 0) {
      await main.git('worktree', 'remove', '--force', dir);
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw new EngineError('pr_checkout_failed', `${pr.repo}: the worktree of ${prRef(src)} could not be made: ${add.stderr.trim()}`);
    }
    // A worktree the task fixes gets what its checks need that git does not hold; one only read needs none of it.
    if (branch) await this.ctx.setUpWorktree({ state: s, config, repo: pr.repo, made: true });
    if (branch && !args.includes('-b')) return { sha: (await here.git('rev-parse', 'HEAD')).stdout.trim(), here, branch };
    if (branch) await main.git('config', `branch.${branch}.${OWNER_KEY}`, s.taskId);
    return { sha, here, branch };
  }

  /** Where the steps that fix a pull request work: its worktree, on the task's branch. */
  async prWorktree(s: TaskState, config: Config): Promise<void> {
    await this.#checkout(s, config);
  }

  /**
   * Where a reviewed pull request is fixed by hand ("Fix in terminal"): the review's own worktree, which is removed once
   * the review is done, made again at the tip of the pull request as its forge has it now. One there already is a fix
   * begun: it stays as it is.
   */
  async fixWorktree(s: TaskState, config: Config): Promise<string> {
    const { pr, src, main, dir, fetch } = this.#prRepo(s, config);
    if (await exists(dir)) return dir;
    const tip = await fetch(prFetchRef(src, pr));
    const add = await main.gitWith({ timeoutMs: SLOW_GIT_MS }, 'worktree', 'add', '--detach', dir, tip);
    if (add.code !== 0) throw new EngineError('pr_checkout_failed', `${pr.repo}: the worktree to fix ${prRef(src)} in could not be made: ${add.stderr.trim()}`);
    return dir;
  }

  /** A reviewed pull request's repo here: its checkout, the task's worktree of it, and a fetch from its origin. */
  #prRepo(s: TaskState, config: Config) {
    const pr = s.spec!.pr!;
    const src = s.source as Extract<Source, { kind: 'pr' }>;
    const r = config.repos[pr.repo];
    if (!r) throw new EngineError('pr_repo_unknown', `${pr.repo}, the repo of ${prRef(src)}, is not in the config any more`);
    const main = new GitRepo(path.resolve(this.ctx.workspace, r.path));
    const dir = this.ctx.layout.worktree(s.taskId, pr.repo);
    const fetch = async (ref: string): Promise<string> => {
      const f = await main.gitWith({ timeoutMs: SLOW_GIT_MS }, 'fetch', '--no-tags', 'origin', ref);
      if (f.code !== 0) throw new EngineError('pr_fetch_failed', `${pr.repo}: git fetch origin ${ref} failed: ${(f.stderr || f.stdout).trim().split('\n').slice(-3).join(' ')}`);
      return (await main.git('rev-parse', 'FETCH_HEAD')).stdout.trim();
    };
    return { pr, src, main, dir, fetch };
  }

  /** What a pull request's review would post: from the reviewers' verdicts, on the diff they read. */
  async reviewToPost(s: TaskState, config: Config): Promise<ReviewPost> {
    const pr = s.spec!.pr!;
    const verdicts = reviewedVerdicts(s);
    const summaries = await Promise.all(
      verdicts.map(async (v) => {
        const block = lastJsonBlock(await this.ctx.svc.readArtifact(s.taskId, v.artifact).catch(() => ''));
        const value = block.ok ? (block.value as { summary?: unknown }) : null;
        return { agent: v.agent, status: v.status, summary: value && typeof value.summary === 'string' ? value.summary : '' };
      })
    );
    const diff = await this.ctx.svc.readArtifact(s.taskId, `reviews/r${s.review.round}/diff.patch`).catch(() => '');
    const dir = this.ctx.layout.worktree(s.taskId, pr.repo);
    const place = { verdicts, summaries, diff, repo: pr.repo, dir, forbidAttribution: config.policy.forbidAiAttribution, omit: s.reviewOmit ?? [] };
    // Fixes pushed moved the lines a comment would name: the review is one comment then, as `pr.post: summary` asks.
    const pushed = fixesPushed(s);
    const post =
      pushed || s.pipeline.prPost === 'summary'
        ? summaryPost({ ...place, rounds: await this.#rounds(s), ...(pushed && { pushed: { branch: pr.head, commit: (await new GitRepo(dir).git('rev-parse', 'HEAD')).stdout.trim() } }) })
        : reviewPost(place);
    // A credential of the repo's (its .env and the like) or one an agent quoted never leaves this machine.
    const values = secretValues(await Promise.all(SECRET_FILES.flatMap((f) => [path.join(dir, f), path.join(this.ctx.workspace, this.#repoPath(config, pr.repo), f)]).map((f) => fs.promises.readFile(f, 'utf8').catch(() => ''))));
    const clean = (text: string): string => redact(text, values).split(dir).join('<worktree>');
    return { ...post, inline: post.inline.map((c) => ({ ...c, body: clean(c.body) })), summary: (missed) => clean(post.summary(missed)) };
  }

  /** The findings of each round of the review, one per place, by severity. */
  async #rounds(s: TaskState): Promise<RoundCount[]> {
    const byRound = new Map<number, { findings: Finding[] }[]>();
    for (const e of await this.ctx.svc.events(s.taskId)) {
      if (e.type !== 'stage_completed' || !e.verdict) continue;
      const n = Number((/(?:^|\/)r(\d+)\//.exec(e.artifact) ?? [])[1] ?? 1);
      byRound.set(n, [...(byRound.get(n) ?? []), e.verdict]);
    }
    return [...byRound.entries()]
      .sort(([a], [b]) => a - b)
      .map(([round, verdicts]) => {
        const k: RoundCount = { round, blocker: 0, major: 0, minor: 0 };
        for (const f of mergedFindings(verdicts)) k[f.severity]++;
        return k;
      });
  }

  #repoPath(config: Config, name: string): string {
    const r = config.repos[name];
    return r ? r.path : name;
  }
}
