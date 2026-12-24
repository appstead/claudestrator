// What a task does with its work once its stages are through: commits it on the task branch (the repo's hooks in the
// sandbox, signed outside it), pushes it after the pre-push hook ran in the sandbox, opens draft PRs or MRs, and posts
// a pull request's review.
import { widened } from './widen';
import * as fs from 'fs';
import * as path from 'path';
import { EngineError } from './errors';
import { ownTemp } from './files';
import { getChildEnv, pushBase, taskRepos, SLOW_GIT_MS, type TaskRepo } from './git';
import { runShell, sandboxNote, withoutCredentials } from './gates';
import { changeRequests, ForgeError, issueLine, postReview, postSummary, prRef, type PostedComments, type Remote, type Run } from './forge';
import { branchName, sharedBranch } from './machine';
import { commitSubject, openingTitle, prBody, prTitle, withTaskSection } from './pr';
import { sourceRef } from './intake';
import { shq, type Launcher } from './sandbox';
import type { BitbucketClient } from './bitbucket';
import { REVIEW_MARKER, type ReviewPost } from './review';
import type { TaskService } from './store';
import type { StateLayout } from './state';
import type { Config, EventBody, Source, TaskState } from './types';
import type { CommentResult, Live } from './wire';

/** How long a repo's commit or pre-push hook may run. */
const HOOK_TIMEOUT_MS = 15 * 60000;
/** How long uploading a repo's Git LFS files may take. */
const LFS_TIMEOUT_MS = 30 * 60000;

/** Something Stop ends (a hook, a push): its signal, and its end, after which Stop no longer reaches it. */
interface Stoppable {
  signal: AbortSignal;
  release(): void;
}

/** What publishing needs of the engine. */
interface PublishHost {
  workspace: string;
  layout: StateLayout;
  svc: Pick<TaskService, 'state' | 'record' | 'dir' | 'events'>;
  /** How gh and glab run, as the engine has it now. */
  cli(): Run;
  config(): Promise<Config>;
  dispatch(taskId: string, body: EventBody): Promise<unknown>;
  ensureSandbox(config: Config): Promise<void>;
  sandboxFor(config: Config, allowWrite: string[], opts: { git?: boolean; runsOutside?: string[] }): Launcher | undefined;
  runsOutside(dirs: string[]): Promise<string[]>;
  remoteOf(name: string, dir: string, config: Config): Promise<Remote | null>;
  bitbucket(): BitbucketClient | null;
  setLive(taskId: string, live: Live | null): void;
  log(level: string, message: string, taskId?: string): void;
  /** Registers something Stop ends for the task. */
  stoppable(taskId: string): Stoppable;
  comment(s: TaskState, text: string, what: string): Promise<CommentResult>;
  reviewToPost(s: TaskState, config: Config): Promise<ReviewPost>;
}

interface PrePushArgs {
  r: TaskRepo;
  branch: string;
  config: Config;
  signal?: AbortSignal | undefined;
  /** Where on origin it goes, and the commit there now, when that is not the branch of the same name. */
  to?: { ref: string; sha: string };
}

class Publisher {
  readonly #host: PublishHost;

  constructor(host: PublishHost) {
    this.#host = host;
  }

  /** Whether the task was stopped (here, or in its log by another process) since `run` started. */
  async #stopped(taskId: string, run: Stoppable): Promise<boolean> {
    return run.signal.aborted || (await this.#host.svc.state(taskId)).status === 'stopped';
  }

  async commit(s: TaskState): Promise<void> {
    const host = this.#host;
    host.setLive(s.taskId, { phase: 'committing', text: 'Committing' });
    const config = widened(await host.config(), s);
    await host.ensureSandbox(config);
    const subject = commitSubject(s, config.policy.forbidAiAttribution);
    const ref = sourceRef(s.source);
    const body = ref ? `Refs: ${ref}` : '';
    const branch = branchName(s) as string;
    const committed: string[] = [];
    const tmp = await ownTemp('commit-');
    // Stop ends a commit hook that runs (it can take minutes), and no repo after it is committed.
    const run = host.stoppable(s.taskId);
    try {
      const message = path.join(tmp, 'message.txt');
      await fs.promises.writeFile(message, body ? `${subject}\n\n${body}\n` : `${subject}\n`);
      for (const r of taskRepos({ workspace: host.workspace, layout: host.layout, state: s, config, names: s.repos.map((x) => x.name) })) {
        if (await this.#stopped(s.taskId, run)) return;
        if (!(await r.git.isRepo())) continue;
        // Claude Code's empty staging folders, left where an agent's session worked, are not the task's: the repo's
        // commit hooks would take them for its own (a module missing from a project map).
        await r.git.removeWriteStaging();
        if ((await r.git.dirty()).length) {
          // The work is committed on the task branch only: another branch checked out meanwhile (main, another task's)
          // would get it instead.
          const current = await r.git.branch();
          if (current !== branch) throw new EngineError('wrong_branch', `${r.name} is on ${current || 'a detached HEAD'}, not the task branch ${branch}; switch back (git switch ${branch}) and try again`);
          const staged = await r.git.addAll();
          if (staged.code !== 0) throw new EngineError('git_failed', `${r.name}: the changes could not be staged, so nothing was committed (git add, exit ${staged.code}):\n${staged.stderr.trim().slice(-8000)}`);
          // The repo's commit hooks run here, and they are code the agents could change (`.husky/pre-commit`, a
          // package.json script): in the sandbox, which lets git write its objects and refs, not its config or hooks.
          // Unsigned here: signing needs your keys (~/.gnupg, ~/.ssh), which the sandbox never lets anything read. The
          // commit the hooks passed is signed below, outside it.
          const launch = host.sandboxFor(config, [r.dir, ...(await r.git.gitDirs())], { git: true, runsOutside: await host.runsOutside([r.dir]) });
          const c = await runShell(`git -c commit.gpgsign=false commit -F ${shq(message)}`, { cwd: r.dir, env: withoutCredentials(getChildEnv(), config.policy.checkEnv), timeoutMs: HOOK_TIMEOUT_MS, signal: run.signal, launch });
          if (await this.#stopped(s.taskId, run)) return;
          if (c.code !== 0) {
            await host.dispatch(s.taskId, { type: 'commit_failed', repo: r.name, output: `${c.output.trim().slice(-8000)}${launch ? sandboxNote(c.output) : ''}` });
            return;
          }
        }
        if (!(await r.git.branchChanges(r.base, branch)).length) continue;
        // Signed as git would sign it (commit.gpgsign), with your keys, git's hooks off: the hooks ran in the sandbox.
        // Also a commit a stopped run left unsigned.
        if ((await r.git.git('config', '--bool', 'commit.gpgsign')).stdout.trim() === 'true' && !(await r.git.headSigned(`refs/heads/${branch}`))) {
          // Signing amends the commit checked out: on another branch, the task's would be pushed unsigned.
          const current = await r.git.branch();
          if (current !== branch) throw new EngineError('wrong_branch', `${r.name}: the task's commit on ${branch} is not signed yet (commit.gpgsign is on), and the repo is on ${current || 'a detached HEAD'}; switch back (git switch ${branch}) and try again`);
          const signed = await r.git.git('commit', '--amend', '--no-edit', '--no-verify', '--allow-empty', '-S');
          if (signed.code !== 0) {
            await host.dispatch(s.taskId, { type: 'commit_failed', repo: r.name, output: `the commit was made, but signing it failed (commit.gpgsign is on):\n${signed.stderr.trim().slice(-8000)}` });
            return;
          }
        }
        committed.push(r.name);
      }
    } finally {
      run.release();
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
    await host.dispatch(s.taskId, { type: 'committed', repos: committed });
  }

  /**
   * Runs the repo's pre-push hook the way git would, in the sandbox: git itself pushes with your credentials and
   * network, which the hook (code the agents could change) must not get. Null when it passes or there is none.
   */
  async prePush({ r, branch, config, signal, to }: PrePushArgs): Promise<string | null> {
    const hooks = await r.git.hooksDir();
    if (!hooks) return null;
    const hook = path.join(hooks, 'pre-push');
    try {
      await fs.promises.access(hook, fs.constants.X_OK);
    } catch {
      return null;
    }
    const url = (await r.git.git('remote', 'get-url', 'origin')).stdout.trim();
    // Git LFS uploads with your credentials, outside the sandbox (publish does it before the push): its part of the hook
    // is skipped here, where it could reach neither.
    const lfs = await r.git.usesLfs();
    const local = (await r.git.git('rev-parse', `refs/heads/${branch}`)).stdout.trim();
    const remote = to ? to.sha : (await r.git.git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`)).stdout.trim() || '0'.repeat(local.length || 40);
    const launch = this.#host.sandboxFor(config, [r.dir, ...(await r.git.gitDirs())], { git: true, runsOutside: await this.#host.runsOutside([r.dir]) });
    const run = await runShell(`${shq(hook)} origin ${shq(url)}`, {
      cwd: r.dir,
      env: { ...withoutCredentials(getChildEnv(), config.policy.checkEnv), ...(lfs && { GIT_LFS_SKIP_PUSH: '1' }) },
      timeoutMs: HOOK_TIMEOUT_MS,
      input: `refs/heads/${branch} ${local} ${to ? to.ref : `refs/heads/${branch}`} ${remote}\n`,
      ...(signal && { signal }),
      launch,
    });
    if (run.code === 0) return null;
    return `${run.output.trim().slice(-8000) || `the pre-push hook exited with ${run.code}`}${launch ? sandboxNote(run.output) : ''}`;
  }

  async publish(s: TaskState): Promise<void> {
    if (s.spec && s.spec.pr) return this.#pushToPr(s);
    const host = this.#host;
    const config = await host.config();
    const branch = branchName(s) as string;
    const taskDir = host.svc.dir(s.taskId);
    const all = taskRepos({ workspace: host.workspace, layout: host.layout, state: s, config, names: s.repos.map((r) => r.name) });
    const shared = sharedBranch(s) !== null;
    const from = new Map(await Promise.all(all.map(async (r) => [r.name, await pushBase({ repo: r, state: s, branch })] as const)));
    const changed = await Promise.all(all.map(async (r) => (await r.git.branchChanges(from.get(r.name)!, branch)).length > 0));
    const repos = all.filter((_, i) => changed[i]);
    const prs = { ...s.prs };
    await host.ensureSandbox(config);
    // Each repo's PRs (GitHub) or MRs (GitLab), by its origin.
    const remotes = new Map(await Promise.all(repos.map(async (r) => [r.name, await host.remoteOf(r.name, r.dir, config)] as const)));
    const bitbucket = host.bitbucket();
    const requests = new Map(repos.map((r) => [r.name, changeRequests({ remote: remotes.get(r.name) ?? null, dir: r.dir, run: host.cli(), bitbucket })] as const));
    // A repo whose PR could not be opened (Bitbucket without a token) stops the publish before anything is pushed.
    const cannot = repos.filter((r) => !prs[r.name] && requests.get(r.name)!.problem);
    if (cannot.length) throw new EngineError('pr_failed', cannot.map((r) => `${r.name}: ${requests.get(r.name)!.problem}`).join('\n'));
    const tmp = await ownTemp('pr-');
    /** The PR's description, in a file. `body`: what a PR the group's tasks share says now; this task's section joins it. */
    const bodyFile = async (repo: string, body = ''): Promise<string> => {
      const f = path.join(tmp, `${repo}.md`);
      const closes = issueLine({ source: s.source, remote: remotes.get(repo) ?? null, prs: repos.length });
      const own = await prBody({ state: await host.svc.state(s.taskId), repo, taskDir, language: config.language, prs, forbidAttribution: config.policy.forbidAiAttribution, ...(closes && { issueLine: closes }) });
      await fs.promises.writeFile(f, shared ? withTaskSection({ body, taskId: s.taskId, title: prTitle(s, config.policy.forbidAiAttribution), section: own }) : own);
      return f;
    };
    /** The repos whose PR was there already: one the group's tasks share gets this task's section. */
    const joined = new Set<string>();
    // Stop ends a pre-push hook that runs, and nothing after it is pushed or opened; a resume finds what was.
    const run = host.stoppable(s.taskId);
    const stopped = (): Promise<boolean> => this.#stopped(s.taskId, run);
    try {
      for (const r of repos) {
        if (prs[r.name]) continue;
        if (await stopped()) return;
        host.setLive(s.taskId, { phase: 'publishing', text: `Checking ${r.name} before the push` });
        const refused = await this.prePush({ r, branch, config: widened(config, s), signal: run.signal });
        if (await stopped()) return;
        if (refused) throw new EngineError('push_failed', `${r.name}: the pre-push hook failed:\n${refused}`);
        if (await r.git.usesLfs()) {
          // `.lfsconfig` says where the upload goes, and it runs here, outside the sandbox, with your credentials: one
          // the agents changed could send the files to any host, committed or only in the working tree (git-ignored, so
          // no diff shows it). You read it and push yourself.
          const since = from.get(r.name)!;
          if ((await r.git.branchChanges(since, branch)).includes('.lfsconfig') || (await r.git.lfsConfigChanged(since))) {
            throw new EngineError('push_failed', `${r.name}: the agents changed .lfsconfig, which says where Git LFS uploads the files; check it and push this branch yourself`);
          }
          host.setLive(s.taskId, { phase: 'publishing', text: `Uploading ${r.name}'s Git LFS files` });
          const up = await r.git.gitWith({ timeoutMs: LFS_TIMEOUT_MS, signal: run.signal }, 'lfs', 'push', 'origin', branch);
          if (await stopped()) return;
          if (up.code !== 0) throw new EngineError('push_failed', `${r.name}: uploading its Git LFS files failed: ${(up.stderr || up.stdout).trim()}`);
        }
        host.setLive(s.taskId, { phase: 'publishing', text: `Pushing ${r.name}` });
        // The hook has run, in the sandbox; git would run it again outside.
        const push = await r.git.gitWith({ timeoutMs: SLOW_GIT_MS, signal: run.signal }, 'push', '--no-verify', '-u', 'origin', branch);
        if (await stopped()) return;
        if (push.code !== 0) {
          // Never forced: a fix pushed to the group's PR while this task worked keeps its place under the task's commit.
          const moved = shared && /non-fast-forward|fetch first|rejected/.test(push.stderr);
          throw new EngineError('push_failed', moved ? `${r.name}: origin's ${branch} has commits that came after this task started (a fix to its PR?); bring them in, then retry: git -C ${shq(r.dir)} pull --rebase origin ${branch}` : `${r.name}: ${push.stderr.trim()}`);
        }
        // A retry after a partial failure (or a Stop mid-publish) finds the PR it already opened.
        const forge = requests.get(r.name)!;
        const open = await forge.findOpen(branch, run.signal);
        if (await stopped()) return;
        if (open) {
          prs[r.name] = open;
          joined.add(r.name);
          await host.svc.record(s.taskId, { type: 'pr_opened', repo: r.name, url: open });
          continue;
        }
        const draft = config.policy.draftPrsOnly || s.prWish?.draft === true;
        host.setLive(s.taskId, { phase: 'publishing', text: `Opening a ${draft ? 'draft ' : ''}${forge.noun} in ${r.name}` });
        const pr = await forge.create({ base: r.target, head: branch, title: openingTitle(s, config.policy.forbidAiAttribution), bodyFile: await bodyFile(r.name), draft, signal: run.signal });
        if (!pr.ok && (await stopped())) return;
        if (!pr.ok) throw new EngineError('pr_failed', `${r.name}: ${pr.error}`);
        prs[r.name] = pr.value;
        // Told at once: a later repo that fails leaves this PR open, and the task says where.
        await host.svc.record(s.taskId, { type: 'pr_opened', repo: r.name, url: pr.value });
      }
      if (await stopped()) return;
      // Every body lists the others, so link them once all exist; one the group's tasks share gets this task's section.
      const several = Object.keys(prs).length > 1;
      for (const r of repos.filter((x) => several || (shared && joined.has(x.name)))) {
        const forge = requests.get(r.name)!;
        const url = prs[r.name]!;
        const now = shared ? await forge.body(url) : null;
        // What it says could not be read: it is not written over.
        const edit = now && !now.ok ? now : await forge.setBody(url, await bodyFile(r.name, now ? now.value : ''));
        if (!edit.ok) host.log('warn', `${url} ${joined.has(r.name) ? 'has the commits, but its description could not be updated' : 'was opened, but its description could not list the other PRs'}: ${edit.error}`, s.taskId);
      }
    } finally {
      run.release();
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
    await host.dispatch(s.taskId, { type: 'published', prs });
    if (s.answers.some((a) => a.id === 'confirm-push' && a.option === 'push-comment')) {
      host.setLive(s.taskId, { phase: 'publishing', text: `Commenting on ${(s.source as Extract<Source, { kind: 'jira' }>).key}` });
      await host.comment(s, `${config.policy.draftPrsOnly || s.prWish?.draft ? 'Draft PRs' : 'PRs'}, in merge order:\n\n${s.repos.filter((r) => prs[r.name]).map((r) => `${r.name}: ${prs[r.name]}`).join('\n')}`, 'prs');
    }
  }

  /**
   * Sends a pull request's fixes to its own branch: the task's commits on top of the one its review read, as a
   * fast-forward only. One that moved since (someone pushed) is not overwritten; one from a fork is not pushed to.
   */
  async #pushToPr(s: TaskState): Promise<void> {
    const host = this.#host;
    const pr = s.spec!.pr!;
    const src = s.source as Extract<Source, { kind: 'pr' }>;
    if (pr.fork) throw new EngineError('push_failed', `${prRef(src)} comes from a fork, which this machine does not push to: keep the fixes local (branch ${branchName(s)}) and send them yourself`);
    const config = await host.config();
    const branch = branchName(s) as string;
    const [r] = taskRepos({ workspace: host.workspace, layout: host.layout, state: s, config, names: [pr.repo] });
    const pushed = { [pr.repo]: pr.url };
    if (!r || !(await r.git.branchChanges(r.base, branch)).length) {
      // Nothing went to it: its review is not told of fixes pushed.
      await host.dispatch(s.taskId, { type: 'published', prs: {} });
      return;
    }
    await host.ensureSandbox(config);
    const to = { ref: `refs/heads/${pr.head}`, sha: pr.headSha };
    const run = host.stoppable(s.taskId);
    try {
      host.setLive(s.taskId, { phase: 'publishing', text: `Checking ${r.name} before the push` });
      const refused = await this.prePush({ r, branch, config: widened(config, s), signal: run.signal, to });
      if (await this.#stopped(s.taskId, run)) return;
      if (refused) throw new EngineError('push_failed', `${r.name}: the pre-push hook failed:\n${refused}`);
      if (await r.git.usesLfs()) {
        if ((await r.git.branchChanges(r.base, branch)).includes('.lfsconfig') || (await r.git.lfsConfigChanged(r.base))) throw new EngineError('push_failed', `${r.name}: the agents changed .lfsconfig, which says where Git LFS uploads the files; check it and push this branch yourself`);
        host.setLive(s.taskId, { phase: 'publishing', text: `Uploading ${r.name}'s Git LFS files` });
        const up = await r.git.gitWith({ timeoutMs: LFS_TIMEOUT_MS, signal: run.signal }, 'lfs', 'push', 'origin', branch);
        if (await this.#stopped(s.taskId, run)) return;
        if (up.code !== 0) throw new EngineError('push_failed', `${r.name}: uploading its Git LFS files failed: ${(up.stderr || up.stdout).trim()}`);
      }
      host.setLive(s.taskId, { phase: 'publishing', text: `Pushing the fixes to ${pr.head}` });
      // Never forced: a branch that moved since the review read it keeps what is on it.
      const push = await r.git.gitWith({ timeoutMs: SLOW_GIT_MS, signal: run.signal }, 'push', '--no-verify', 'origin', `refs/heads/${branch}:${to.ref}`);
      if (await this.#stopped(s.taskId, run)) return;
      if (push.code !== 0) {
        const moved = /non-fast-forward|fetch first|rejected/.test(push.stderr);
        throw new EngineError('push_failed', moved ? `${pr.head} has commits the review did not read (pushed since it started): the fixes stay on ${branch}; merge them in yourself, or review it again` : `${r.name}: ${push.stderr.trim()}`);
      }
    } finally {
      run.release();
    }
    await host.dispatch(s.taskId, { type: 'published', prs: pushed });
  }

  /** Posts a pull request's review, as you said: its line comments and its summary, under your own login or token. */
  async postPr(s: TaskState): Promise<void> {
    const host = this.#host;
    const src = s.source as Extract<Source, { kind: 'pr' }>;
    const config = await host.config();
    const post = await host.reviewToPost(s, config);
    host.setLive(s.taskId, { phase: 'publishing', text: `Posting the review to ${prRef(src)}` });
    const tmp = await ownTemp('review-');
    // What an earlier try already put on the pull request is in the task's log, a line comment at a time.
    const marker = 'Review comment posted: ';
    const done = new Set((await host.svc.events(s.taskId)).flatMap((e) => (e.type === 'note' && e.message.startsWith(marker) ? [e.message.slice(marker.length)] : [])));
    const already: PostedComments = {
      done,
      record: async (key) => {
        done.add(key);
        await host.svc.record(s.taskId, { type: 'note', message: `${marker}${key}` });
      },
    };
    let posted;
    try {
      posted = post.single
        ? await postSummary({ src, pr: s.spec!.pr!, body: post.summary([]), marker: REVIEW_MARKER, run: host.cli(), bitbucket: host.bitbucket(), tmp })
        : await postReview({ src, pr: s.spec!.pr!, post, run: host.cli(), bitbucket: host.bitbucket(), tmp, already });
    } catch (e) {
      throw e instanceof ForgeError ? new EngineError('post_failed', e.message) : e;
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
    await host.dispatch(s.taskId, { type: 'review_posted', url: posted.url, inline: posted.inline });
  }
}

export type { PublishHost, Stoppable };
export { Publisher };
