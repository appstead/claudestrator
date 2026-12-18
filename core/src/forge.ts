// Forges: GitHub and GitLab, reached through their own CLIs (gh, glab) under your login, never by an agent. Their issues
// are tasks' sources; their pull and merge requests are where a task's branches go.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { bitbucketRequests, postBitbucketReview, postBitbucketSummary, readBitbucketPullRequest, type BitbucketClient } from './bitbucket';
import type { ExecResult } from './git';
import type { InlineComment, ReviewPost } from './review';
import type { ForgeKind, ForgeOverride, PullRequestInfo, Source } from './types';

/** How a command runs: `exec` in the extension, a fake in tests. Never rejects. */
type Run = (cmd: string, args: readonly string[], opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }) => Promise<ExecResult>;

type GithubSource = Extract<Source, { kind: 'github' }>;
type PrSource = Extract<Source, { kind: 'pr' }>;
type GitlabSource = Extract<Source, { kind: 'gitlab' }>;
type ForgeIssue = GithubSource | GitlabSource;

/**
 * A repo's origin on a forge: `project` is `owner/name` on GitHub, the full path (`group/sub/name`) on GitLab,
 * `workspace/repo` on Bitbucket.
 */
interface Remote {
  forge: ForgeKind;
  host: string;
  project: string;
}

/** A failed forge call: `cli_missing` when its CLI is not installed, `forge_auth` when it is not signed in, else `forge_failed`. */
class ForgeError extends Error {
  readonly code: 'cli_missing' | 'forge_auth' | 'forge_failed';

  constructor(code: ForgeError['code'], message: string) {
    super(message);
    this.name = 'ForgeError';
    this.code = code;
  }
}

/** The forges with a CLI of their own; Bitbucket has none, and is reached over its REST API. */
type CliForge = Exclude<ForgeKind, 'bitbucket'>;

const CLI: Record<CliForge, { cmd: string; name: string }> = {
  github: { cmd: 'gh', name: 'GitHub CLI (gh)' },
  gitlab: { cmd: 'glab', name: 'GitLab CLI (glab)' },
};

/**
 * Which forge a host is by its name: `bitbucket.org` is Bitbucket Cloud, `gitlab` in it is GitLab, `github` GitHub,
 * anything else neither (a self-managed GitLab on `git.acme.com` says so with `repos.<name>.forge`; Bitbucket Data
 * Center has another API, and is not one).
 */
function forgeOfHost(host: string): ForgeKind | null {
  if (/^bitbucket\.org(:\d+)?$/i.test(host)) return 'bitbucket';
  if (/gitlab/i.test(host)) return 'gitlab';
  if (/github/i.test(host)) return 'github';
  return null;
}

/**
 * A git remote URL as a forge project: `https://host/group/name(.git)`, `ssh://git@host[:port]/group/name.git` or
 * `git@host:group/name.git`. An http(s) URL keeps its port (the forge's web and API are there); an ssh one does not
 * (its port is ssh's). `forge` names the forge when the host does not say; null for a remote that is neither forge's.
 */
function parseRemote(url: string, forge?: ForgeOverride): Remote | null {
  const u = url.trim();
  let host: string;
  let pathname: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      return null;
    }
    host = /^https?:$/.test(parsed.protocol) ? parsed.host : parsed.hostname;
    pathname = decodeURIComponent(parsed.pathname);
  } else {
    const scp = u.match(/^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/)(\S+)$/);
    if (!scp) return null;
    host = scp[1]!;
    pathname = scp[2]!;
  }
  const project = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  const kind = forge ?? forgeOfHost(host);
  if (!kind || !host || !/^[^/\s]+(\/[^/\s]+)+$/.test(project)) return null;
  return { forge: kind, host: host.toLowerCase(), project };
}

/**
 * Whether a link's host is a remote's (both in lower case): the same, or the same with the web's port when the remote is
 * reached over ssh, which keeps no port (`gitlab.acme.com:8443` and `git@gitlab.acme.com:group/x.git`).
 */
const sameHost = (link: string, remote: string): boolean => link === remote || (!remote.includes(':') && link.replace(/:\d+$/, '') === remote);

/** `owner/name#12`: how a forge writes an issue of another project. */
const issueRef = (src: ForgeIssue): string => `${src.kind === 'github' ? src.repo : src.project}#${src.number}`;

/** `owner/name#12`, or GitLab's `group/name!7` for a merge request. */
const prRef = (src: PrSource): string => `${src.project}${src.forge === 'gitlab' ? '!' : '#'}${src.number}`;

// ---------- issues ----------

interface IssueComment {
  author: string;
  created: string;
  body: string;
}

/** An issue as a ticket needs it. */
interface ForgeIssueRead {
  title: string;
  url: string;
  body: string;
  labels: string[];
  comments: IssueComment[];
}

/** The most comments read of an issue: the latest say most, and every agent reads them. */
const MAX_COMMENTS = 100;

/** How many of a pull request's commits `gh pr view --json commits` gives at most: its last ones. */
const GH_COMMITS = 100;

interface FailureArgs {
  forge: CliForge;
  res: ExecResult;
  what: string;
}

/** What a failed CLI call means, in words that say what to do. */
function failure({ forge, res, what }: FailureArgs): ForgeError {
  const cli = CLI[forge];
  if (res.code === 127) return new ForgeError('cli_missing', `${cli.name} is not installed: install it and run ${cli.cmd} auth login to ${what}`);
  const text = `${res.stderr}\n${res.stdout}`.trim();
  const last = text.split('\n').filter((l) => l.trim()).slice(-3).join(' ').slice(0, 500);
  if (/auth login|not logged in|authenticat|401 Unauthorized/i.test(text)) return new ForgeError('forge_auth', `${cli.name} is not signed in here (${last}): run ${cli.cmd} auth login to ${what}`);
  return new ForgeError('forge_failed', `${cli.cmd} could not ${what}: ${last || `it exited with ${res.code}`}`);
}

interface ParseJsonArgs {
  res: ExecResult;
  forge: CliForge;
  what: string;
}

/** JSON a call returned, or null for what is not: a lookup that may fail on its own. */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseJson({ res, forge, what }: ParseJsonArgs): unknown {
  try {
    return JSON.parse(res.stdout);
  } catch {
    throw new ForgeError('forge_failed', `${CLI[forge].cmd} gave no JSON when asked to ${what}: ${res.stdout.slice(0, 200)}`);
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The project's path as GitLab's API takes it in a URL: `group%2Fsub%2Fname`. */
const gitlabProject = (project: string): string => `projects/${encodeURIComponent(project)}`;

interface GlabApiArgs {
  run: Run;
  host: string;
  args: string[];
  opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } | undefined;
}

/** A `glab api` call against the project's own host, which may be another than glab's default. */
function glabApi({ run, host, args, opts = {} }: GlabApiArgs): Promise<ExecResult> {
  return run('glab', ['api', '--hostname', host, ...args], { timeoutMs: 60000, ...opts });
}

/** How many pages of a GitLab list are read (100 to a page): past that, what was not read is said so. */
const MAX_GITLAB_PAGES = 10;

interface GlabPagesArgs {
  run: Run;
  host: string;
  /** The list's endpoint, with its own query if any. */
  endpoint: string;
  /** Stops at the page that holds what it looks for. */
  until?: (page: Record<string, unknown>[]) => boolean;
}

/** A GitLab list, page after page; `complete`: none was left unread. A page that cannot be read fails the whole. */
async function glabPages({ run, host, endpoint, until }: GlabPagesArgs): Promise<{ items: Record<string, unknown>[]; complete: boolean } | { failed: ExecResult }> {
  const items: Record<string, unknown>[] = [];
  for (let page = 1; page <= MAX_GITLAB_PAGES; page++) {
    const res = await glabApi({ run, host, args: [`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`] });
    if (res.code !== 0) return { failed: res };
    const got = list(safeJson(res.stdout)).map(obj);
    items.push(...got);
    if (got.length < 100 || until?.(got)) return { items, complete: true };
  }
  return { items, complete: false };
}

/** Reads an issue with the forge's CLI: title, body, labels and comments (GitLab's system notes left out). */
async function readIssue(src: ForgeIssue, run: Run): Promise<ForgeIssueRead> {
  const what = `read ${issueRef(src)}`;
  if (src.kind === 'github') {
    const repo = src.host === 'github.com' ? src.repo : `${src.host}/${src.repo}`;
    const res = await run('gh', ['issue', 'view', String(src.number), '--repo', repo, '--json', 'title,body,url,labels,comments'], { timeoutMs: 60000 });
    if (res.code !== 0) throw failure({ forge: 'github', res, what });
    const data = obj(parseJson({ res, forge: 'github', what }));
    return {
      title: str(data.title),
      url: str(data.url) || `https://${src.host}/${src.repo}/issues/${src.number}`,
      body: str(data.body),
      labels: list(data.labels).map((l) => str(obj(l).name)).filter(Boolean),
      comments: list(data.comments)
        .slice(-MAX_COMMENTS)
        .map((c) => ({ author: str(obj(obj(c).author).login) || 'unknown', created: str(obj(c).createdAt), body: str(obj(c).body) })),
    };
  }
  const base = `${gitlabProject(src.project)}/issues/${src.number}`;
  const [issue, notes] = await Promise.all([glabApi({ run, host: src.host, args: [base] }), glabApi({ run, host: src.host, args: [`${base}/notes?sort=desc&order_by=created_at&per_page=${MAX_COMMENTS}`] })]);
  if (issue.code !== 0) throw failure({ forge: 'gitlab', res: issue, what });
  const data = obj(parseJson({ res: issue, forge: 'gitlab', what }));
  // Comments are a ticket's context, not the ticket: an issue whose notes cannot be read is still read.
  // The newest, read newest first, in the order they were written.
  const raw = notes.code === 0 ? list(parseJson({ res: notes, forge: 'gitlab', what })).reverse() : [];
  return {
    title: str(data.title),
    url: str(data.web_url) || `https://${src.host}/${src.project}/-/issues/${src.number}`,
    body: str(data.description),
    labels: list(data.labels).map(str).filter(Boolean),
    comments: raw
      .map(obj)
      .filter((n) => n.system !== true)
      .map((n) => ({ author: str(obj(n.author).username) || 'unknown', created: str(n.created_at), body: str(n.body) })),
  };
}

// ---------- pull and merge requests ----------

/** A PR or MR, as a readiness check lists it. */
interface ChangeRequestItem {
  number: number;
  title: string;
  url: string;
  state: string;
  draft: boolean;
  head: string;
  base: string;
  mergedAt: string;
}

interface CreateArgs {
  base: string;
  head: string;
  title: string;
  /** The description, a Markdown file. */
  bodyFile: string;
  draft: boolean;
  signal?: AbortSignal;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

/** A repo's pull requests (GitHub, Bitbucket) or merge requests (GitLab). */
interface ChangeRequests {
  readonly forge: ForgeKind;
  /** `PR` or `MR`, as the forge calls them. */
  readonly noun: 'PR' | 'MR';
  /** Why nothing could be opened here (Bitbucket without a token), asked before anything is pushed; null when it can. */
  readonly problem: string | null;
  /** The open one from `branch`, or null: a retry after a partial publish finds what it opened. */
  findOpen(branch: string, signal?: AbortSignal): Promise<string | null>;
  create(args: CreateArgs): Promise<Outcome<string>>;
  /** Its description as it is now. */
  body(url: string): Promise<Outcome<string>>;
  setBody(url: string, bodyFile: string): Promise<Outcome<true>>;
  /** Those that mention `term` (an issue key), open or not. */
  search(term: string): Promise<Outcome<ChangeRequestItem[]>>;
}

const lastLines = (res: ExecResult): string => (res.stderr.trim() || res.stdout.trim()).split('\n').slice(-3).join(' ');

/** GitHub, as Claudestrator always opened PRs: `gh` in the repo, which finds its project from the checkout. */
function githubRequests(dir: string, run: Run): ChangeRequests {
  const gh = (args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> => run('gh', args, { cwd: dir, timeoutMs: 60000, ...opts });
  return {
    forge: 'github',
    noun: 'PR',
    problem: null,
    async findOpen(branch, signal) {
      const res = await gh(['pr', 'view', branch, '--json', 'url,state', '--jq', 'select(.state == "OPEN") | .url'], signal ? { signal } : {});
      return res.code === 0 && /^https?:\/\//.test(res.stdout.trim()) ? res.stdout.trim() : null;
    },
    async create({ base, head, title, bodyFile, draft, signal }) {
      const res = await gh(['pr', 'create', ...(draft ? ['--draft'] : []), '--base', base, '--head', head, '--title', title, '--body-file', bodyFile], { timeoutMs: 120000, ...(signal && { signal }) });
      if (res.code !== 0) return { ok: false, error: res.stderr.trim() || res.stdout.trim() };
      const url = res.stdout.trim().split('\n').reverse().find((l) => /^https?:\/\//.test(l.trim()));
      return { ok: true, value: url ? url.trim() : res.stdout.trim() };
    },
    async body(url) {
      const res = await gh(['pr', 'view', url, '--json', 'body', '--jq', '.body']);
      return res.code === 0 ? { ok: true, value: res.stdout.trimEnd() } : { ok: false, error: lastLines(res) || `gh exited with ${res.code}` };
    },
    async setBody(url, bodyFile) {
      const res = await gh(['pr', 'edit', url, '--body-file', bodyFile], { timeoutMs: 120000 });
      return res.code === 0 ? { ok: true, value: true } : { ok: false, error: lastLines(res) || `gh exited with ${res.code}` };
    },
    async search(term) {
      const res = await gh(['pr', 'list', '--search', term, '--state', 'all', '--limit', '50', '--json', 'number,title,url,state,isDraft,headRefName,baseRefName,mergedAt']);
      if (res.code !== 0) return { ok: false, error: lastLines(res) || `gh exited with ${res.code}` };
      let data: unknown;
      try {
        data = JSON.parse(res.stdout);
      } catch {
        data = null;
      }
      return {
        ok: true,
        value: list(data).map(obj).map((p) => ({
          number: Number(p.number) || 0,
          title: str(p.title),
          url: str(p.url),
          state: str(p.state).toLowerCase(),
          draft: p.isDraft === true,
          head: str(p.headRefName),
          base: str(p.baseRefName),
          mergedAt: str(p.mergedAt),
        })),
      };
    },
  };
}

interface GitlabRequestsArgs {
  remote: Remote;
  dir: string;
  run: Run;
}

interface SendArgs {
  method: 'POST' | 'PUT';
  endpoint: string;
  bodyFile: string;
  fields: Record<string, string>;
  signal?: AbortSignal | undefined;
}

/**
 * GitLab, over its REST API through `glab api` on the project's host: no prompt to answer, and the same calls on every
 * glab version. A draft is an MR whose title starts with `Draft:`, which every GitLab reads.
 */
function gitlabRequests({ remote, dir, run }: GitlabRequestsArgs): ChangeRequests {
  const project = gitlabProject(remote.project);
  const api = (args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> => glabApi({ run, host: remote.host, args, opts: { cwd: dir, ...opts } });
  /** A JSON request body, written next to the Markdown file it is made from (Claudestrator's own temp folder). */
  const send = async ({ method, endpoint, bodyFile, fields, signal }: SendArgs): Promise<ExecResult> => {
    const description = await fs.promises.readFile(bodyFile, 'utf8');
    const input = `${bodyFile}.${method.toLowerCase()}.json`;
    await fs.promises.writeFile(input, JSON.stringify({ ...fields, description }));
    return api(['--method', method, '--header', 'Content-Type: application/json', '--input', input, endpoint], { timeoutMs: 120000, ...(signal && { signal }) });
  };
  return {
    forge: 'gitlab',
    noun: 'MR',
    problem: null,
    async findOpen(branch, signal) {
      const res = await api([`${project}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`], signal ? { signal } : {});
      if (res.code !== 0) return null;
      try {
        const first = obj(list(JSON.parse(res.stdout))[0]);
        return /^https?:\/\//.test(str(first.web_url)) ? str(first.web_url) : null;
      } catch {
        return null;
      }
    },
    async create({ base, head, title, bodyFile, draft, signal }) {
      const res = await send({ method: 'POST', endpoint: `${project}/merge_requests`, bodyFile, fields: { source_branch: head, target_branch: base, title: draft ? `Draft: ${title}` : title }, signal });
      if (res.code !== 0) return { ok: false, error: failure({ forge: 'gitlab', res, what: `open a merge request from ${head}` }).message };
      try {
        const url = str(obj(JSON.parse(res.stdout)).web_url);
        if (url) return { ok: true, value: url };
      } catch {
        // below
      }
      return { ok: false, error: `glab opened no merge request it could name: ${res.stdout.slice(0, 200)}` };
    },
    async body(url) {
      const iid = url.match(/\/merge_requests\/(\d+)/);
      if (!iid) return { ok: false, error: `${url} is not a merge request's address` };
      const res = await api([`${project}/merge_requests/${iid[1]}`]);
      if (res.code !== 0) return { ok: false, error: lastLines(res) || `glab exited with ${res.code}` };
      try {
        return { ok: true, value: str(obj(JSON.parse(res.stdout)).description) };
      } catch {
        return { ok: false, error: `glab answered about ${url} with something other than JSON` };
      }
    },
    async setBody(url, bodyFile) {
      const iid = url.match(/\/merge_requests\/(\d+)/);
      if (!iid) return { ok: false, error: `${url} is not a merge request's address` };
      const res = await send({ method: 'PUT', endpoint: `${project}/merge_requests/${iid[1]}`, bodyFile, fields: {} });
      return res.code === 0 ? { ok: true, value: true } : { ok: false, error: lastLines(res) || `glab exited with ${res.code}` };
    },
    async search(term) {
      const res = await api([`${project}/merge_requests?state=all&in=title,description&per_page=50&search=${encodeURIComponent(term)}`]);
      if (res.code !== 0) return { ok: false, error: failure({ forge: 'gitlab', res, what: 'list merge requests' }).message };
      let data: unknown;
      try {
        data = JSON.parse(res.stdout);
      } catch {
        data = null;
      }
      return {
        ok: true,
        value: list(data).map(obj).map((m) => ({
          number: Number(m.iid) || 0,
          title: str(m.title),
          url: str(m.web_url),
          state: str(m.state),
          draft: m.draft === true || m.work_in_progress === true,
          head: str(m.source_branch),
          base: str(m.target_branch),
          mergedAt: str(m.merged_at),
        })),
      };
    },
  };
}

interface ChangeRequestsArgs {
  remote: Remote | null;
  dir: string;
  run: Run;
  /** Bitbucket Cloud's REST client, when a token is saved. */
  bitbucket?: BitbucketClient | null | undefined;
}

/** A repo's PRs or MRs, by its origin: GitLab's, Bitbucket's, else GitHub's (as before there were others). */
function changeRequests({ remote, dir, run, bitbucket }: ChangeRequestsArgs): ChangeRequests {
  if (remote && remote.forge === 'gitlab') return gitlabRequests({ remote, dir, run });
  if (remote && remote.forge === 'bitbucket') return bitbucketRequests(remote, bitbucket ?? null);
  return githubRequests(dir, run);
}

interface IssueLineArgs {
  source: Source;
  remote: Remote | null;
  prs: number;
}

/**
 * The line of a PR's description that ties it to the task's issue on the same forge: `Closes #12` (or `owner/name#12`
 * from another project), which closes the issue when it merges. With several PRs it is `Refs`: the first to merge
 * would close an issue the others are still part of. Nothing for an issue elsewhere (its link is in the description).
 */
function issueLine({ source, remote, prs }: IssueLineArgs): string | undefined {
  if ((source.kind !== 'github' && source.kind !== 'gitlab') || !remote || remote.forge !== source.kind || remote.host !== source.host.toLowerCase()) return undefined;
  const project = source.kind === 'github' ? source.repo : source.project;
  const ref = project.toLowerCase() === remote.project.toLowerCase() ? `#${source.number}` : issueRef(source);
  return `${prs > 1 ? 'Refs' : 'Closes'} ${ref}`;
}

// ---------- pull requests under review ----------

/** A pull request as its review needs it: the ticket's text, and what to check out and comment on. */
interface ForgePullRequest extends ForgeIssueRead {
  base: string;
  head: string;
  headSha: string;
  baseSha?: string;
  startSha?: string;
  /** Its branch is in another repository than the one it merges into. */
  fork?: true;
  /** Why it is not yours (`PullRequestInfo.notYours`). */
  notYours?: string;
}

/** Why a pull request is not yours: `me` is your account (null: not read), `author` who opened it, `others` the authors of its commits. */
function notYoursWhy({ forge, me, author, others }: { forge: string; me: string | null; author: string; others: string[] }): string | undefined {
  if (!me) return `who you are on ${forge} could not be read`;
  if (author.toLowerCase() !== me.toLowerCase()) return `${author || 'someone else'} opened it`;
  const theirs = [...new Set(others.filter((o) => o.toLowerCase() !== me.toLowerCase()))];
  return theirs.length ? `it has commits by ${theirs.join(', ')}` : undefined;
}

interface ReadPullRequestArgs {
  src: PrSource;
  run: Run;
  bitbucket: BitbucketClient | null;
}

/** Reads a pull request with its forge's CLI, or Bitbucket's API. */
async function readPullRequest({ src, run, bitbucket }: ReadPullRequestArgs): Promise<ForgePullRequest> {
  const what = `read ${prRef(src)}`;
  if (src.forge === 'bitbucket') {
    if (!bitbucket) throw new ForgeError('forge_auth', `${prRef(src)} is on Bitbucket, read with an API token: save one in Integrations → Bitbucket`);
    try {
      return await readBitbucketPullRequest({ client: bitbucket, project: src.project, n: src.number });
    } catch (e) {
      throw new ForgeError('forge_failed', `Bitbucket could not ${what}: ${(e as Error).message}`);
    }
  }
  if (src.forge === 'github') {
    const repo = src.host === 'github.com' ? src.project : `${src.host}/${src.project}`;
    const [res, user] = await Promise.all([
      run('gh', ['pr', 'view', String(src.number), '--repo', repo, '--json', 'title,body,url,baseRefName,headRefName,headRefOid,isCrossRepository,comments,author,commits'], { timeoutMs: 60000 }),
      run('gh', ['api', '--hostname', src.host, 'user'], { timeoutMs: 60000 }),
    ]);
    if (res.code !== 0) throw failure({ forge: 'github', res, what });
    const d = obj(parseJson({ res, forge: 'github', what }));
    const me = user.code === 0 ? str(obj(safeJson(user.stdout)).login) || null : null;
    // A commit by someone without an account here names no login: someone else's, too.
    const others = list(d.commits).flatMap((c) => list(obj(c).authors).map((a) => str(obj(a).login) || str(obj(a).name) || 'unknown'));
    // gh reads a pull request's last 100 commits: with that many, one before them could be anyone's.
    if (list(d.commits).length >= GH_COMMITS) others.push(`(more than ${GH_COMMITS - 1} commits, not all read)`);
    const notYours = notYoursWhy({ forge: 'GitHub', me, author: str(obj(d.author).login), others });
    return {
      title: str(d.title),
      url: str(d.url) || prPage(src),
      body: str(d.body),
      labels: [],
      comments: list(d.comments)
        .slice(-MAX_COMMENTS)
        .map((c) => ({ author: str(obj(obj(c).author).login) || 'unknown', created: str(obj(c).createdAt), body: str(obj(c).body) })),
      base: str(d.baseRefName),
      head: str(d.headRefName),
      headSha: str(d.headRefOid),
      ...(d.isCrossRepository === true && { fork: true as const }),
      ...(notYours && { notYours }),
    };
  }
  const base = `${gitlabProject(src.project)}/merge_requests/${src.number}`;
  const [mr, notes, commits, user] = await Promise.all([
    glabApi({ run, host: src.host, args: [base] }),
    glabApi({ run, host: src.host, args: [`${base}/notes?sort=desc&order_by=created_at&per_page=${MAX_COMMENTS}`] }),
    glabPages({ run, host: src.host, endpoint: `${base}/commits` }),
    glabApi({ run, host: src.host, args: ['user'] }),
  ]);
  if (mr.code !== 0) throw failure({ forge: 'gitlab', res: mr, what });
  const d = obj(parseJson({ res: mr, forge: 'gitlab', what }));
  // GitLab names a commit's author by the email in it: yours are the ones your account has.
  const u = user.code === 0 ? obj(safeJson(user.stdout)) : {};
  const mine = [u.email, u.commit_email, u.public_email].map(str).filter(Boolean).map((e) => e.toLowerCase());
  // A commit not read could be anyone's.
  const others = 'failed' in commits ? ['(its commits could not be read)'] : [...commits.items.filter((c) => !mine.includes(str(c.author_email).toLowerCase())).map((c) => str(c.author_name) || str(c.author_email) || 'unknown'), ...(commits.complete ? [] : [`(more than ${MAX_GITLAB_PAGES * 100} commits, not all read)`])];
  const notYours = notYoursWhy({ forge: 'GitLab', me: str(u.username) || null, author: str(obj(d.author).username), others });
  const refs = obj(d.diff_refs);
  return {
    title: str(d.title),
    url: str(d.web_url) || prPage(src),
    body: str(d.description),
    labels: list(d.labels).map(str).filter(Boolean),
    comments: (notes.code === 0 ? list(parseJson({ res: notes, forge: 'gitlab', what })).reverse() : [])
      .map(obj)
      .filter((n) => n.system !== true)
      .map((n) => ({ author: str(obj(n.author).username) || 'unknown', created: str(n.created_at), body: str(n.body) })),
    base: str(d.target_branch),
    head: str(d.source_branch),
    headSha: str(refs.head_sha) || str(d.sha),
    ...(str(refs.base_sha) && { baseSha: str(refs.base_sha) }),
    ...(str(refs.start_sha) && { startSha: str(refs.start_sha) }),
    ...(d.source_project_id !== undefined && d.source_project_id !== d.target_project_id && { fork: true as const }),
    ...(notYours && { notYours }),
  };
}

/**
 * A pull request's page, as its forge lays out its links: what a task names it by until its forge has said (a review
 * task before it read its pull request, or one that could not).
 */
function prPage(src: PrSource): string {
  if (src.forge === 'github') return `https://${src.host}/${src.project}/pull/${src.number}`;
  if (src.forge === 'gitlab') return `https://${src.host}/${src.project}/-/merge_requests/${src.number}`;
  return `https://${src.host}/${src.project}/pull-requests/${src.number}`;
}

/**
 * What `git fetch origin <ref>` brings of a pull request's head: GitHub's and GitLab's own refs (forks too), else the
 * branch it comes from, which on Bitbucket is in the repo itself.
 */
function prFetchRef(src: PrSource, pr: Pick<PullRequestInfo, 'head'>): string {
  if (src.forge === 'github') return `pull/${src.number}/head`;
  if (src.forge === 'gitlab') return `merge-requests/${src.number}/head`;
  return `refs/heads/${pr.head}`;
}

interface PostArgs {
  src: PrSource;
  pr: PullRequestInfo;
  post: ReviewPost;
  run: Run;
  bitbucket: BitbucketClient | null;
  /** Claudestrator's own temp folder, where the requests' bodies are written. */
  tmp: string;
  /** The line comments an earlier try already posted, so a try again after a failure does not post them twice. */
  already?: PostedComments | undefined;
}

/** Which line comments of a review are on the pull request already, and where a new one is written down as it lands. */
interface PostedComments {
  /** `commentKey`s of the comments that are there. */
  done: ReadonlySet<string>;
  record(key: string): Promise<void>;
}

/** What tells a line comment from another: its place and its words. */
const commentKey = (c: InlineComment): string => `${c.path}:${c.line}:${crypto.createHash('sha1').update(c.body).digest('hex').slice(0, 12)}`;

/** Where the review is, and how many of its comments landed on lines. */
interface Posted {
  url: string;
  inline: number;
}

interface GhArgs {
  endpoint: string;
  file: string;
  body: unknown;
}

/**
 * Posts a review: on GitHub one review (a comment, neither an approval nor a request for changes) on the commit that
 * was reviewed, with its line comments. GitHub refuses the whole review for one line it will not take (it does not say
 * which): then each line comment goes on its own, and the review carries the summary, which lists the ones refused.
 * On GitLab and Bitbucket each line comment on its own, then the summary, which lists the ones a line refused.
 */
async function postReview({ src, pr, post, run, bitbucket, tmp, already }: PostArgs): Promise<Posted> {
  // A try again after a failure (the summary, a refused request) goes on where the last one stopped.
  const posted = already?.done ?? new Set<string>();
  const fresh = post.inline.filter((c) => !posted.has(commentKey(c)));
  const landed = (c: InlineComment): Promise<void> => (already ? already.record(commentKey(c)) : Promise.resolve());
  const kept = post.inline.length - fresh.length;
  if (src.forge === 'bitbucket') {
    if (!bitbucket) throw new ForgeError('forge_auth', `${prRef(src)} is on Bitbucket, posted to with an API token: save one in Integrations → Bitbucket`);
    // Each line comment that the API takes is written down at once, whatever the summary does after it.
    const recording = Object.create(bitbucket) as BitbucketClient;
    recording.request = async (req) => {
      const res = await bitbucket.request(req);
      const sent = obj(req.body);
      const at = obj(sent.inline);
      if (typeof at.path === 'string' && typeof at.to === 'number') await landed({ path: at.path, line: at.to, body: str(obj(sent.content).raw) });
      return res;
    };
    const res = await postBitbucketReview({ client: recording, project: src.project, n: src.number, post: { ...post, inline: fresh } });
    return { ...res, inline: res.inline + kept };
  }
  const input = async (name: string, body: unknown): Promise<string> => {
    const file = path.join(tmp, name);
    await fs.promises.writeFile(file, JSON.stringify(body));
    return file;
  };
  if (src.forge === 'github') {
    const pulls = `repos/${src.project}/pulls/${src.number}`;
    const gh = async ({ endpoint, file, body }: GhArgs): Promise<ExecResult> => run('gh', ['api', '--hostname', src.host, '--method', 'POST', '--header', 'Content-Type: application/json', '--input', await input(file, body), endpoint], { timeoutMs: 120000 });
    const line = (c: InlineComment) => ({ path: c.path, line: c.line, side: 'RIGHT', body: c.body });
    const review = (inline: InlineComment[], missed: InlineComment[]): Promise<ExecResult> => gh({ endpoint: `${pulls}/reviews`, file: `review-${inline.length}.json`, body: { commit_id: pr.headSha, event: 'COMMENT', body: post.summary(missed), comments: inline.map(line) } });
    let res = await review(fresh, []);
    let missed: InlineComment[] = [];
    // A line GitHub will not take (it moved, it is not in the diff it has) fails the whole review: nothing was posted.
    if (res.code !== 0 && fresh.length && /\b422\b|Unprocessable|could not be resolved|pull_request_review_thread/i.test(`${res.stderr}${res.stdout}`)) {
      for (const [i, c] of fresh.entries()) {
        const one = await gh({ endpoint: `${pulls}/comments`, file: `line-${i}.json`, body: { commit_id: pr.headSha, ...line(c) } });
        if (one.code !== 0) missed = [...missed, c];
        else await landed(c);
      }
      res = await review([], missed);
    } else if (res.code === 0) {
      // Posted whole: written down before anything else can fail, so a try again after that does not post the lines twice.
      for (const c of fresh) await landed(c);
    }
    if (res.code !== 0) throw failure({ forge: 'github', res, what: `post the review to ${prRef(src)}` });
    return { url: str(obj(parseJson({ res, forge: 'github', what: 'post the review' })).html_url) || pr.url, inline: post.inline.length - missed.length };
  }
  const base = `${gitlabProject(src.project)}/merge_requests/${src.number}`;
  const missed: InlineComment[] = [];
  for (const c of fresh) {
    // A line the PR did not change is named by both its numbers; an added one by its new number only.
    const position = { position_type: 'text', base_sha: pr.baseSha, start_sha: pr.startSha, head_sha: pr.headSha, new_path: c.path, old_path: c.oldPath ?? c.path, new_line: c.line, ...(c.oldLine !== undefined && { old_line: c.oldLine }) };
    const res = await glabApi({ run, host: src.host, args: ['--method', 'POST', '--header', 'Content-Type: application/json', '--input', await input(`line-${missed.length}-${c.line}.json`, { body: c.body, position }), `${base}/discussions`], opts: { timeoutMs: 120000 } });
    if (res.code !== 0) missed.push(c);
    else await landed(c);
  }
  const res = await glabApi({ run, host: src.host, args: ['--method', 'POST', '--header', 'Content-Type: application/json', '--input', await input('summary.json', { body: post.summary(missed) }), `${base}/notes`], opts: { timeoutMs: 120000 } });
  if (res.code !== 0) throw failure({ forge: 'gitlab', res, what: `post the review to ${prRef(src)}` });
  const id = obj(parseJson({ res, forge: 'gitlab', what: 'post the review' })).id;
  const note = typeof id === 'number' || typeof id === 'string' ? String(id) : '';
  return { url: note ? `${pr.url}#note_${note}` : pr.url, inline: post.inline.length - missed.length };
}

interface SummaryArgs {
  src: PrSource;
  pr: PullRequestInfo;
  /** The comment, opening with `marker`. */
  body: string;
  marker: string;
  run: Run;
  bitbucket: BitbucketClient | null;
  tmp: string;
}

/**
 * Posts a review as one comment on the pull request, or, when an earlier review of yours posted one (it opens with
 * `marker`), puts this one in its place: the pull request keeps one, the latest. Only yours is replaced.
 */
async function postSummary({ src, pr, body, marker, run, bitbucket, tmp }: SummaryArgs): Promise<Posted> {
  const what = `post the review to ${prRef(src)}`;
  if (src.forge === 'bitbucket') {
    if (!bitbucket) throw new ForgeError('forge_auth', `${prRef(src)} is on Bitbucket, posted to with an API token: save one in Integrations → Bitbucket`);
    return { url: await postBitbucketSummary({ client: bitbucket, project: src.project, n: src.number, body, marker }), inline: 0 };
  }
  const file = path.join(tmp, 'summary.json');
  await fs.promises.writeFile(file, JSON.stringify({ body }));
  const send = ['--header', 'Content-Type: application/json', '--input', file];
  if (src.forge === 'github') {
    const api = (args: string[]): Promise<ExecResult> => run('gh', ['api', '--hostname', src.host, ...args], { timeoutMs: 120000 });
    const issue = `repos/${src.project}/issues`;
    const [me, listed] = await Promise.all([api(['user']), api(['--paginate', '--jq', '.[] | {id, login: .user.login, mine: (.body | startswith($m))}'.replace('$m', JSON.stringify(marker)), `${issue}/${src.number}/comments?per_page=100`])]);
    if (me.code !== 0) throw failure({ forge: 'github', res: me, what });
    if (listed.code !== 0) throw failure({ forge: 'github', res: listed, what });
    const login = str(obj(parseJson({ res: me, forge: 'github', what })).login);
    const ours = listed.stdout.split('\n').flatMap((l) => {
      const c = obj(safeJson(l));
      return c.mine === true && str(c.login) === login && typeof c.id === 'number' ? [c.id] : [];
    });
    const id = ours.pop();
    const res = await api(id === undefined ? ['--method', 'POST', ...send, `${issue}/${src.number}/comments`] : ['--method', 'PATCH', ...send, `${issue}/comments/${id}`]);
    if (res.code !== 0) throw failure({ forge: 'github', res, what });
    return { url: str(obj(parseJson({ res, forge: 'github', what })).html_url) || pr.url, inline: 0 };
  }
  const base = `${gitlabProject(src.project)}/merge_requests/${src.number}`;
  const me = await glabApi({ run, host: src.host, args: ['user'] });
  if (me.code !== 0) throw failure({ forge: 'gitlab', res: me, what });
  const username = str(obj(parseJson({ res: me, forge: 'gitlab', what })).username);
  const isMine = (n: Record<string, unknown>): boolean => !n.system && str(obj(n.author).username) === username && str(n.body).startsWith(marker);
  // Newest first, and only as far as yours: an active merge request has many notes, the system's too.
  const notes = await glabPages({ run, host: src.host, endpoint: `${base}/notes?sort=desc&order_by=created_at`, until: (page) => page.some(isMine) });
  if ('failed' in notes) throw failure({ forge: 'gitlab', res: notes.failed, what });
  const mine = notes.items.find(isMine);
  const nid = mine && (typeof mine.id === 'number' || typeof mine.id === 'string') ? String(mine.id) : '';
  const res = await glabApi({ run, host: src.host, args: ['--method', nid ? 'PUT' : 'POST', ...send, nid ? `${base}/notes/${nid}` : `${base}/notes`], opts: { timeoutMs: 120000 } });
  if (res.code !== 0) throw failure({ forge: 'gitlab', res, what });
  const id = obj(parseJson({ res, forge: 'gitlab', what })).id;
  return { url: typeof id === 'number' || typeof id === 'string' ? `${pr.url}#note_${id}` : pr.url, inline: 0 };
}

export type { ChangeRequestItem, ChangeRequests, CreateArgs, ForgeIssue, ForgeIssueRead, ForgePullRequest, Outcome, Posted, PostedComments, Remote, Run };
export { CLI, ForgeError, changeRequests, commentKey, forgeOfHost, issueLine, issueRef, parseRemote, postReview, postSummary, prFetchRef, prPage, prRef, readIssue, readPullRequest, sameHost };
