// What the reviewers of a task read, and what a pull request's review would post: the diff of a round, a pull request's
// code in a worktree of its own, the checks that were still red.
import * as fs from 'fs';
import * as path from 'path';
import { exists } from './files';
import { prRef, prFetchRef } from './forge';
import { AS_TEXT, GitRepo, heldWork, OWNER_KEY, removeWorktree, SLOW_GIT_MS, taskDiff, taskRepos, worktreeOf } from './git';
import { lastJsonBlock } from './prompt';
import { branchName, fixBranch, fixesPushed, reviewedVerdicts } from './machine';
import { onRepos } from './pipeline';
import { mergedFindings } from './review-rules';
import { reviewPost, summaryPost, type ReviewPost, type RoundCount } from './review';
import { redact, secretValues } from './secrets';
import { EngineError } from './errors';
import type { TaskService } from './store';
import { setAsideCutOff, type TaskWorktree } from './worktree-setup';
import type { Config, EventOf, Finding, Source, Step, TaskState } from './types';
import type { StateLayout } from './state';

/** The repo's files of credentials whose values its review must never carry. */
const SECRET_FILES = ['.env', '.env.local', '.env.production', 'keystore.properties'];

/** A task as no other is, also not a later one with its id. */
const madeKey = (s: TaskState): string => `${s.taskId} ${s.createdAt}`;

/** A branch name that is free, for what a deleted task left on `branch`. */
async function freeName(main: GitRepo, branch: string): Promise<string> {
  for (let n = 1; ; n++) {
    const name = `${branch}-old${n > 1 ? `-${n}` : ''}`;
    if (!(await main.hasBranch(name))) return name;
  }
}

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
  /** The tasks whose worktree this process made, before a step of theirs started: by id and when they were made, as a deleted task's id comes back. */
  readonly #made = new Set<string>();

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
   * of its rounds are in it. One only reviewed has it detached, made again when it is elsewhere. What a deleted task
   * with the same id left is not this one's: its worktree goes and its branch makes room, or the review does not start.
   */
  async #checkout(s: TaskState, config: Config): Promise<{ sha: string; here: GitRepo; branch: string | null }> {
    const { pr, src, main, dir, fetch } = this.#prRepo(s, config);
    const branch = s.pipeline.stages.some(onRepos) ? branchName(s) : null;
    const here = new GitRepo(dir);
    const own = await this.#isOwn(s);
    if (own && branch && (await exists(dir)) && (await here.branch()) === branch) {
      await this.ctx.setUpWorktree({ state: s, config, repo: pr.repo, made: false });
      return { sha: (await here.git('rev-parse', 'HEAD')).stdout.trim(), here, branch };
    }
    await fetch(prFetchRef(src, pr));
    const sha = (await main.git('rev-parse', '--verify', '--quiet', `${pr.headSha}^{commit}`)).stdout.trim();
    if (!sha) throw new EngineError('pr_moved', `${prRef(src)} no longer has the commit ${pr.headSha.slice(0, 12)} it had when the task read it (force-pushed?): start its review again`);
    if (own && !branch && (await exists(dir)) && (await here.git('rev-parse', 'HEAD')).stdout.trim() === sha) return { sha, here, branch };
    if (!own) await this.#clearLeftovers(s, { main, here, sha });
    else if (await exists(dir)) await this.#removeUnused({ main, here, branch, sha });
    // The branch is this task's: there already, it holds what an earlier run of the task committed on it.
    const args = !branch ? ['--detach', dir, sha] : (await main.hasBranch(branch)) ? [dir, branch] : ['-b', branch, dir, sha];
    const add = await main.gitWith({ timeoutMs: SLOW_GIT_MS }, 'worktree', 'add', ...args);
    if (add.code !== 0) {
      await main.git('worktree', 'remove', '--force', dir);
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw new EngineError('pr_checkout_failed', `${pr.repo}: the worktree of ${prRef(src)} could not be made: ${add.stderr.trim()}`);
    }
    if (args.includes('-b')) await main.git('config', `branch.${branch}.${OWNER_KEY}`, s.taskId);
    this.#made.add(madeKey(s));
    // A worktree the task fixes gets what its checks need that git does not hold; one only read needs none of it.
    if (branch) await this.ctx.setUpWorktree({ state: s, config, repo: pr.repo, made: true });
    return { sha: (await here.git('rev-parse', 'HEAD')).stdout.trim(), here, branch };
  }

  /**
   * Whether the worktree and the branch under the task's id are its own. Its first reviewer starts only once they are
   * made: before any step of it started, one this process did not make for it is what a deleted task left.
   */
  async #isOwn(s: TaskState): Promise<boolean> {
    return this.#made.has(madeKey(s)) || (await this.ctx.svc.events(s.taskId)).some((e) => e.type === 'stage_started');
  }

  /**
   * Makes room for a new task's worktree and branch where a deleted task with its id left some. A worktree with work in
   * it is yours to deal with; commits that are nowhere else stay, under another branch name the task's log gives.
   */
  async #clearLeftovers(s: TaskState, { main, here, sha }: { main: GitRepo; here: GitRepo; sha: string }): Promise<void> {
    const branch = fixBranch(s.taskId);
    if (await exists(here.dir)) {
      for (const note of await setAsideCutOff(here.dir)) await this.#note(s, note);
      // Commits on a detached HEAD, such as the head of a pull request force-pushed since.
      if ((await here.branch()) === 'HEAD' && (await here.hasOwnCommits('HEAD', [sha]))) {
        const kept = await freeName(main, branch);
        const made = await main.git('branch', '--no-track', kept, (await here.git('rev-parse', 'HEAD')).stdout.trim());
        if (made.code === 0) await this.#note(s, `The worktree of a deleted task with this id had commits on no branch: they are on ${kept} now.`);
      }
      await this.#removeUnused({ main, here, branch, sha });
    }
    if (!(await main.hasBranch(branch))) return;
    await main.git('worktree', 'prune'); // a worktree whose folder is gone still holds its branch
    const at = (await main.branch()) === branch ? main.dir : (await worktreeOf(main, branch))?.dir;
    if (at) throw new EngineError('pr_checkout_failed', `${branch}, the branch this review works on, is there already (a deleted task's?) and checked out in ${at}; switch that to another branch, then retry`);
    if (!(await main.hasOwnCommits(branch, [sha]))) {
      await main.git('branch', '-D', branch);
      return;
    }
    const kept = await freeName(main, branch);
    const moved = await main.git('branch', '-m', branch, kept);
    if (moved.code !== 0) throw new EngineError('pr_checkout_failed', `${branch} holds commits of a deleted task and could not be renamed: ${moved.stderr.trim()}; rename or delete it, then retry`);
    await main.git('config', '--unset', `branch.${kept}.${OWNER_KEY}`);
    await this.#note(s, `${branch} held commits of a deleted task with this id: it is ${kept} now, and this review starts at the pull request's commit.`);
  }

  /** Removes a worktree of a pull request that is in the way of the one to make, unless there is work in it. */
  async #removeUnused({ main, here, branch, sha }: { main: GitRepo; here: GitRepo; branch: string | null; sha: string }): Promise<void> {
    const held = await heldWork({ git: here, branch, known: [sha] });
    const r = held ? null : await removeWorktree({ main, dir: here.dir });
    if (r?.code === 0) return;
    throw new EngineError('pr_checkout_failed', `the worktree this review needs cannot be made: ${here.dir} is there already, and ${held ?? `git could not remove it: ${r!.stderr.trim()}`}. Keep what you need of it (commit it on a branch of your own), remove it with \`git worktree remove --force "${here.dir}"\`, then retry`);
  }

  /**
   * Removes the worktree of a review that ended: its code is the forge's. One with work in it stays, an agent's or yours,
   * and the task's log says why.
   */
  async dropWorktree(s: TaskState, config: Config): Promise<void> {
    const { pr, main, dir } = this.#prRepo(s, config);
    if (!(await exists(dir))) return;
    const held = await heldWork({ git: new GitRepo(dir), branch: branchName(s), known: [pr.headSha] });
    const r = held ? null : await removeWorktree({ main, dir });
    if (r?.code !== 0) await this.#note(s, `The review's worktree stays, as ${held ?? `git could not remove it: ${r!.stderr.trim()}`}: ${dir}. "Remove worktrees" in the task's menu removes it.`);
  }

  /** The branch a deleted task fixed its pull request on is no task's any more. */
  async disownBranch(s: TaskState, config: Config): Promise<void> {
    await this.#prRepo(s, config).main.git('config', '--unset', `branch.${fixBranch(s.taskId)}.${OWNER_KEY}`);
  }

  #note(s: TaskState, message: string): Promise<unknown> {
    return this.ctx.svc.record(s.taskId, { type: 'note', message });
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
