// What the engine asks of the configured repos and their forges: where each one's origin is, which branches it has, where
// a task's branch starts, and how each stands now.
import * as path from 'path';
import { BRANCH_PATTERN } from './protocol';
import { onRepos } from './pipeline';
import { changeRequests, parseRemote, sameHost, type Remote, type Run } from './forge';
import { GitRepo, repoCheckout, sharedStart, taskRepos, type StartPoint } from './git';
import { sharedBranch } from './machine';
import { exists } from './files';
import { filterAsync } from './tool-policy';
import { EngineError } from './errors';
import type { BitbucketClient } from './bitbucket';
import type { Classified } from './intake';
import type { TaskService } from './store';
import type { RepoStart, RepoStatus } from './wire';
import type { Config, PlanRepo, Source, TaskState } from './types';
import type { StateLayout } from './state';

/** What the repo queries read of the engine. */
export interface ReposContext {
  readonly workspace: string;
  readonly layout: StateLayout;
  readonly svc: TaskService;
  readonly cli: Run;
  bitbucket(): BitbucketClient | null;
  config(): Promise<Config>;
}

interface RemoteOfArgs {
  name: string;
  dir: string;
  config: Config;
}

/** The branches a checkout's origin has, as last fetched. */
async function originBranches(dir: string): Promise<string[]> {
  const out = await new GitRepo(dir).git('for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes/origin');
  return out.stdout.split('\n').map((x) => x.trim()).filter((n) => n && n !== 'HEAD');
}

/** Branches to pick a start from: `bases` and the usual ones first, then the rest by name. */
function usualFirst(names: ReadonlySet<string>, bases: string[]): string[] {
  const first = [...new Set([...bases, 'main', 'master', 'develop'])].filter((n) => names.has(n));
  return [...first, ...[...names].filter((n) => !first.includes(n)).sort()].slice(0, 500);
}

export class Repos {
  constructor(private readonly ctx: ReposContext) {}

  /** The origins of the configured repos that are on a forge, by repo name. */
  async remotes(config: Config): Promise<{ repo: string; remote: Remote }[]> {
    const found = await Promise.all(
      Object.values(config.repos).map(async (r) => {
        const remote = await this.remoteOf({ name: r.name, dir: path.resolve(this.ctx.workspace, r.path), config });
        return remote ? [{ repo: r.name, remote }] : [];
      })
    );
    return found.flat();
  }

  /**
   * The source an issue reference names: `#12` is an issue of the one forge project the configured repos' origins are
   * on, `owner/name#12` of that project where a repo's origin is (else github.com, where people write it so). Anything
   * else is the source it was classified as.
   */
  async resolveSource(classified: Classified, config: Config, { pr = false }: { pr?: boolean } = {}): Promise<Source> {
    if (classified.kind !== 'issue') return classified;
    // Bitbucket's issues are not read: its teams keep them in Jira. Its pull requests are.
    const remotes = (await this.remotes(config)).filter((x) => pr || x.remote.forge !== 'bitbucket');
    const ref = `${classified.project ?? ''}#${classified.number}`;
    const wanted = classified.project && classified.project.toLowerCase();
    const matching = remotes.filter((x) => !wanted || x.remote.project.toLowerCase() === wanted);
    const projects = [...new Map(matching.map((x) => [`${x.remote.forge}:${x.remote.host}/${x.remote.project}`.toLowerCase(), x.remote])).values()];
    const one = projects.length === 1 ? projects[0]! : null;
    if (!one && wanted && !projects.length) return pr ? { kind: 'pr', forge: 'github', host: 'github.com', project: classified.project!, number: classified.number } : { kind: 'github', host: 'github.com', repo: classified.project!, number: classified.number };
    if (!one) {
      const where = projects.length ? `the repos are in ${projects.map((p) => `${p.project} (${p.host})`).join(', ')}` : `no configured repo has its origin on ${pr ? 'GitHub, GitLab or Bitbucket' : 'GitHub or GitLab'}`;
      throw new EngineError('issue_ambiguous', `${ref} names no one project: ${where}. Write it as owner/name#${classified.number}, or paste the ${pr ? 'pull request' : 'issue'}'s link`);
    }
    if (pr) return { kind: 'pr', forge: one.forge, host: one.host, project: one.project, number: classified.number };
    return one.forge === 'github' ? { kind: 'github', host: one.host, repo: one.project, number: classified.number } : { kind: 'gitlab', host: one.host, project: one.project, number: classified.number };
  }

  /**
   * Whether gh or glab may read an issue on this host under your login: the forge's own (github.com, gitlab.com), or
   * one a repo of this workspace has its origin on. A link names any host it likes (`/-/issues/12` on any of them is
   * GitLab's), and the CLIs send a token to a host they have none for (GH_ENTERPRISE_TOKEN, GITLAB_TOKEN).
   */
  async forgeHostKnown(forge: 'github' | 'gitlab', host: string, config: Config): Promise<boolean> {
    const h = host.toLowerCase();
    if (h === `${forge}.com`) return true;
    return (await this.remotes(config)).some((x) => x.remote.forge === forge && sameHost(h, x.remote.host));
  }

  /** The workspace's repo whose origin a pull request is on, or null. */
  async repoOfPr(src: Extract<Source, { kind: 'pr' }>, config: Config): Promise<string | null> {
    const hit = (await this.remotes(config)).find((x) => x.remote.forge === src.forge && sameHost(src.host.toLowerCase(), x.remote.host) && x.remote.project.toLowerCase() === src.project.toLowerCase());
    return hit ? hit.repo : null;
  }

  /** Whether `branch` is there already, here or on origin, in any of these repos of a task: the repos it is in. */
  async branchTaken(state: TaskState, config: Config, branch: string, names: string[]): Promise<string[]> {
    const repos = await filterAsync(taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state, config, names }), async (x) => {
      const git = new GitRepo(x.checkout);
      return (await git.hasBranch(branch)) || (await git.git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`)).code === 0;
    });
    return repos.map((x) => x.name);
  }

  /** The plan's repos whose named base origin does not have; one origin could not be asked about is not refused. */
  async basesMissing(state: TaskState, config: Config, repos: PlanRepo[]): Promise<PlanRepo[]> {
    const named = repos.filter((r) => r.baseBranch);
    return filterAsync(named, async (r) => (await new GitRepo(taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state, config, names: [r.name] })[0]!.checkout).originHas(r.baseBranch!)) === false);
  }

  /**
   * The plan's repos with the branch each starts from: the one you chose for that repo; else the one for the task wherever origin has it, whatever
   * the plan names; else the plan's; else the group's where origin has it (the tasks of an epic start from its branch,
   * and their PRs go into it); else none, and the repo's base holds.
   */
  async withStartBase(state: TaskState, config: Config, repos: PlanRepo[]): Promise<PlanRepo[]> {
    const chosen = state.baseBranch;
    const group = state.group && state.group.baseBranch;
    const own = state.baseBranches ?? {};
    if (!chosen && !group && !Object.keys(own).length) return repos;
    const has = (name: string, branch: string): Promise<boolean> => new GitRepo(taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state, config, names: [name] })[0]!.checkout).originHas(branch).then((x) => x === true);
    return Promise.all(
      repos.map(async (r) => {
        const picked = own[r.name];
        if (picked && (await has(r.name, picked))) return { ...r, baseBranch: picked };
        if (chosen && (await has(r.name, chosen))) return { ...r, baseBranch: chosen };
        if (r.baseBranch || !group || !(await has(r.name, group))) return r;
        return { ...r, baseBranch: group };
      })
    );
  }

  /**
   * Where the task branch of each of these repos would start, and how its checkout stands against that: what a planner
   * is told, so it plans against the code the task will work on rather than what happens to be checked out. A repo a
   * plan already gave a base keeps it. On the branch the group's tasks share, that is where the last of them left it.
   */
  async startPoints(state: TaskState, config: Config, names: string[]): Promise<Map<string, { base: string; start: StartPoint | null }>> {
    const planned = await this.withStartBase(state, config, names.map((name) => state.repos.find((r) => r.name === name) ?? { name, mode: 'full' as const }));
    const out = new Map<string, { base: string; start: StartPoint | null }>();
    const shared = sharedBranch(state);
    await Promise.all(
      planned.map(async (r) => {
        const [repo] = taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: { ...state, repos: planned }, config, names: [r.name] });
        const git = new GitRepo(repo!.checkout);
        const at = shared && (await git.isRepo()) ? await sharedStart(git, shared) : null;
        out.set(r.name, { base: repo!.target, start: at && at.kind === 'at' ? await git.standing(at) : await git.startPoint(repo!.target) });
      })
    );
    return out;
  }

  /**
   * The branches origin has in the configured repos, as last fetched (nothing is fetched for it): the usual bases
   * first, then the rest by name.
   */
  async startBranches(): Promise<string[]> {
    const config = await this.ctx.config();
    const names = new Set<string>();
    for (const r of Object.values(config.repos)) for (const n of await originBranches(path.resolve(this.ctx.workspace, r.path))) names.add(n);
    return usualFirst(names, [config.baseBranch, ...Object.values(config.repos).map((r) => r.baseBranch)]);
  }

  /**
   * Where each repo of the task would start, and the branches its origin has to start from instead: the planned repos,
   * every configured one before there is a plan. None for a pull request's review, which starts at the pull request.
   */
  async repoStarts(state: TaskState): Promise<RepoStart[]> {
    if (state.source.kind === 'pr') return [];
    const config = await this.ctx.config();
    const named = state.repos.length ? state.repos : Object.keys(config.repos).map((name) => ({ name, mode: 'full' as const }));
    const repos = await this.withStartBase(state, config, named);
    return Promise.all(
      taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: { ...state, repos }, config, names: repos.map((r) => r.name) }).map(async (r) => ({
        repo: r.name,
        base: r.target,
        branches: usualFirst(new Set(await originBranches(r.checkout)), [r.target]),
      }))
    );
  }

  /** The start branches picked per repo, checked: a repo of the task, and a branch its origin has (or could not be asked about). */
  async checkedBases(state: TaskState, config: Config, bases: Record<string, string>): Promise<Record<string, string> | undefined> {
    const picked = Object.entries(bases);
    if (!picked.length) return undefined;
    const repos = state.source.kind === 'pr' ? [] : state.repos.length ? state.repos.map((r) => r.name) : Object.keys(config.repos);
    await Promise.all(
      picked.map(async ([name, branch]) => {
        if (!repos.includes(name)) throw new EngineError('bad_base', `${state.taskId} starts no branch in a repo "${name}"`);
        if (!BRANCH_PATTERN.test(branch)) throw new EngineError('bad_base', `"${branch}" is not a branch name (e.g. main or release/2.x)`);
        if ((await new GitRepo(repoCheckout({ workspace: this.ctx.workspace, config, name })).originHas(branch)) === false) throw new EngineError('bad_base', `origin has no branch ${branch} in ${name}`);
      })
    );
    return bases;
  }

  /**
   * The start branch a task asks for, checked: a branch name, and one origin has in at least one configured repo
   * (each of the others starts from its own base). One no origin could be asked about is let through.
   */
  async checkedBase(config: Config, base: string | undefined, { origin = true }: { origin?: boolean } = {}): Promise<string | undefined> {
    const b = base && base.trim();
    if (!b) return undefined;
    if (!BRANCH_PATTERN.test(b)) throw new EngineError('bad_base', `"${b}" is not a branch name (e.g. main or release/2.x)`);
    const repos = Object.values(config.repos);
    if (!repos.length || !origin) return b;
    const has = await Promise.all(repos.map((r) => new GitRepo(path.resolve(this.ctx.workspace, r.path)).originHas(b)));
    if (has.every((x) => x === false)) throw new EngineError('bad_base', `origin has no branch ${b} in any repo here (${repos.map((r) => r.name).join(', ')}); name one it has, or leave it empty to start from each repo's base`);
    return b;
  }

  /** Whether a step of the task has worked in its repos already (so they are on its branch). */
  async workedOnRepos(s: TaskState): Promise<boolean> {
    const onBranch = (agent: string): boolean => s.pipeline.stages.some((st) => st.agent === agent && onRepos(st));
    return (await this.ctx.svc.events(s.taskId)).some((e) => e.type === 'stage_started' && (Boolean(e.repo) || onBranch(e.agent)));
  }

  /** A repo's origin on a forge (`repos.<name>.forge` names it where the host does not), or null. */
  async remoteOf({ name, dir, config }: RemoteOfArgs): Promise<Remote | null> {
    const r = config.repos[name];
    const url = await new GitRepo(dir).originUrl();
    return url ? parseRemote(url, r && r.forge) : null;
  }

  /**
   * The PRs and MRs that mention a readiness check's issue key, per repo, in a file the verifier reads. Agents reach
   * neither the forges' APIs nor a token for them, so gh or glab runs here, under your own login.
   */
  async listPrs(taskId: string, key: string, repos: { name: string; dir: string }[], config: Config): Promise<string> {
    const sections = await Promise.all(
      repos.map(async (r) => {
        const requests = changeRequests({ remote: await this.remoteOf({ name: r.name, dir: r.dir, config }), dir: r.dir, run: this.ctx.cli, bitbucket: this.ctx.bitbucket() });
        const found = await requests.search(key);
        const where = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' }[requests.forge];
        if (!found.ok) return `## ${r.name}\n\n${where} could not be asked: ${found.error}. Judge the branches and commits.`;
        const line = (p: (typeof found.value)[number]): string => `- ${requests.forge === 'gitlab' ? '!' : '#'}${p.number} [${p.state}${p.draft ? ', draft' : ''}${p.mergedAt ? `, merged ${p.mergedAt.slice(0, 10)}` : ''}] ${p.title}: ${p.head} → ${p.base}, ${p.url}`;
        return `## ${r.name}\n\n${found.value.length ? found.value.map(line).join('\n') : `No ${requests.noun} mentions it.`}`;
      })
    );
    const text = `# Pull and merge requests that mention ${key}\n\nListed by Claudestrator in each repository (gh on GitHub, glab on GitLab, Bitbucket's API), open or not.\n\n${sections.join('\n\n')}\n`;
    return await this.ctx.svc.writeArtifact(taskId, 'github/prs.md', text);
  }

  /** Each configured repo as it stands: there, a repo, its branch, its changes and how it stands against its base. */
  async repoStatus(): Promise<RepoStatus[]> {
    const config = await this.ctx.config();
    // Each repo's git calls at once, and the repos at once: the Repos page waits for the slowest repo, not their sum.
    // One whose changes git cannot list says so on its own row, and the others are shown.
    return Promise.all(
      Object.values(config.repos).map(async (repo): Promise<RepoStatus> => {
        const dir = path.resolve(this.ctx.workspace, repo.path);
        const git = new GitRepo(dir);
        const [there, isRepo] = await Promise.all([exists(dir), git.isRepo()]);
        if (!isRepo) return { name: repo.name, dir, exists: there, isRepo };
        const [branch, dirty, last, sync] = await Promise.all([git.branch(), git.dirty().then((d) => ({ dirty: d.length }), (e: Error) => ({ dirtyError: e.message })), git.lastCommit(), git.aheadBehind(repo.baseBranch)]);
        return { name: repo.name, dir, exists: there, isRepo, branch, ...dirty, last, sync };
      })
    );
  }
}
