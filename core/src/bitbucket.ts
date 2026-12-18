// Bitbucket Cloud: its pull requests over the REST API (it has no CLI of its own like gh or glab), with an Atlassian
// API token kept in VS Code's secret storage. Only Claudestrator calls it, never an agent.
import * as fs from 'fs';
import { redact, send, timedOut } from './http';
import type { ChangeRequestItem, ChangeRequests, ForgePullRequest, Posted, Remote } from './forge';
import type { InlineComment, ReviewPost } from './review';

/** An Atlassian account's email and an API token with Bitbucket's scopes (Basic auth, as Bitbucket's API takes it). */
interface BitbucketAuth {
  email: string;
  token: string;
}

type FetchImpl = typeof globalThis.fetch;

/** A call of Bitbucket's API: its method, its path with the query, the JSON it sends, and what stops it. */
interface BitbucketRequest {
  method: 'GET' | 'POST' | 'PUT';
  pathAndQuery: string;
  body?: unknown;
  signal?: AbortSignal | undefined;
}

interface BitbucketClientOptions {
  fetch?: FetchImpl;
  timeoutMs?: number;
  /** Waits between attempts; tests pass one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
}

const API = 'https://api.bitbucket.org/2.0';
const SETTINGS = 'Integrations → Bitbucket';

/** A failed call; `status` is the HTTP status, or null when no answer came. */
class BitbucketError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'BitbucketError';
    this.status = status;
  }
}

/** What a refusal means, in words that say what to do. */
function refusal(status: number): string {
  switch (status) {
    case 401:
      return `Bitbucket refused the API token: it may have expired, been revoked, lack Bitbucket's scopes, or belong to another email. Create one at id.atlassian.com (with Bitbucket scopes) and save it in ${SETTINGS}`;
    case 403:
      return "the token's account may not do this here: it needs read and write access to the repository's pull requests";
    case 404:
      return "there is no such repository or pull request, or the token's account cannot see it";
    default:
      return '';
  }
}

class BitbucketClient {
  readonly auth: BitbucketAuth;
  readonly fetch: FetchImpl;
  readonly timeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;

  constructor(auth: BitbucketAuth, { fetch = globalThis.fetch, timeoutMs = 30000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: BitbucketClientOptions = {}) {
    this.auth = auth;
    this.fetch = fetch;
    this.timeoutMs = timeoutMs;
    this.sleep = sleep;
  }

  /** One call (http.ts `send`): its JSON (null for a 204), or an error that says why and never carries the token. */
  async request({ method, pathAndQuery, body, signal }: BitbucketRequest): Promise<unknown> {
    const credentials = Buffer.from(`${this.auth.email}:${this.auth.token}`).toString('base64');
    const fail = (what: string, status: number | null): BitbucketError => new BitbucketError(`${method} ${pathAndQuery.split('?')[0]}: ${redact(what, [this.auth.token, credentials])}`, status);
    let answer: { res: Response; data: unknown };
    try {
      answer = await send({ fetch: this.fetch, url: `${API}${pathAndQuery}`, method, headers: { Authorization: `Basic ${credentials}`, Accept: 'application/json' }, body, timeoutMs: this.timeoutMs, signal, sleep: this.sleep });
    } catch (e) {
      if (signal && signal.aborted) throw fail('stopped', null);
      if (e instanceof SyntaxError) throw fail('Bitbucket answered with something that is not JSON', null);
      throw fail(timedOut(e) ? `Bitbucket gave no answer in ${Math.round(this.timeoutMs / 1000)}s` : `the connection to api.bitbucket.org failed: ${(e as Error).message}`, null);
    }
    const { res, data } = answer;
    if (!res.ok) {
      // Bitbucket says why in `error.message` (a branch that is not there, a PR that exists already).
      let detail = '';
      try {
        detail = str(obj(obj(await res.json()).error).message);
      } catch {
        // no JSON
      }
      const hint = refusal(res.status);
      throw fail(`${res.status}${res.statusText ? ` ${res.statusText}` : ''}${detail ? `: ${detail}` : ''}${hint ? `: ${hint}` : ''}`, res.status);
    }
    return res.status === 204 ? null : data;
  }

  /** Who the token is: for the connection test. */
  async myself(): Promise<{ name: string | undefined; email: string | undefined }> {
    const me = obj(await this.request({ method: 'GET', pathAndQuery: '/user' }));
    return { name: str(me.display_name) || str(me.username) || undefined, email: this.auth.email };
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A pull request's page on bitbucket.org, from its `links.html.href`. */
const pageOf = (pr: Record<string, unknown>): string => str(obj(obj(pr.links).html).href);

/** How many pages of a list are read (100 to a page): past that, what was not read is said so. */
const MAX_PAGES = 10;

interface PagesArgs {
  client: BitbucketClient;
  pathAndQuery: string;
  /** Stops at the page that holds what it looks for. */
  until?: (values: Record<string, unknown>[]) => boolean;
}

/** A list's values, page after page as Bitbucket links them (`next`); `complete`: none was left unread. */
async function pages({ client, pathAndQuery, until }: PagesArgs): Promise<{ values: Record<string, unknown>[]; complete: boolean }> {
  const values: Record<string, unknown>[] = [];
  let at: string | null = pathAndQuery;
  for (let n = 0; at !== null && n < MAX_PAGES; n++) {
    const page = obj(await client.request({ method: 'GET', pathAndQuery: at }));
    const got = list(page.values).map(obj);
    values.push(...got);
    const next = str(page.next);
    // Only a page of the same API: a next link elsewhere is not followed with the token.
    at = next.startsWith(`${API}/`) ? next.slice(API.length) : null;
    if (until?.(got)) return { values, complete: true };
  }
  return { values, complete: at === null };
}

/** A value inside a Bitbucket query (BBQL) string: its quotes and backslashes escaped. */
const quoted = (value: string): string => `"${value.replace(/[\\"]/g, '\\$&')}"`;

/**
 * A Bitbucket Cloud repo's pull requests. Without a client (no token saved) nothing is opened, and `problem` says how
 * to fix it before anything is pushed.
 */
function bitbucketRequests(remote: Remote, client: BitbucketClient | null): ChangeRequests {
  const [workspace, ...rest] = remote.project.split('/');
  const repo = `/repositories/${encodeURIComponent(workspace!)}/${encodeURIComponent(rest.join('/'))}`;
  const problem = client ? null : `${remote.project} is on Bitbucket, whose pull requests Claudestrator opens with an API token: create one at id.atlassian.com (with Bitbucket's pull request and repository scopes) and save it in ${SETTINGS}`;
  const call = async <T>(fn: (c: BitbucketClient) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
    if (!client) return { ok: false, error: problem! };
    try {
      return { ok: true, value: await fn(client) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  };
  return {
    forge: 'bitbucket',
    noun: 'PR',
    problem,
    async findOpen(branch, signal) {
      const found = await call(async (c) => obj(await c.request({ method: 'GET', pathAndQuery: `${repo}/pullrequests?state=OPEN&q=${encodeURIComponent(`source.branch.name = ${quoted(branch)}`)}`, signal: signal })));
      if (!found.ok) return null;
      const first = obj(list(found.value.values)[0]);
      return /^https?:\/\//.test(pageOf(first)) ? pageOf(first) : null;
    },
    async create({ base, head, title, bodyFile, draft, signal }) {
      const description = await fs.promises.readFile(bodyFile, 'utf8');
      const made = await call(async (c) => obj(await c.request({ method: 'POST', pathAndQuery: `${repo}/pullrequests`, body: { title, description, source: { branch: { name: head } }, destination: { branch: { name: base } }, draft, close_source_branch: false }, signal: signal })));
      if (!made.ok) return made;
      return pageOf(made.value) ? { ok: true, value: pageOf(made.value) } : { ok: false, error: 'Bitbucket opened no pull request it could name' };
    },
    async body(url) {
      const id = url.match(/\/pull-requests\/(\d+)/);
      if (!id) return { ok: false, error: `${url} is not a Bitbucket pull request's address` };
      return call(async (c) => str(obj(await c.request({ method: 'GET', pathAndQuery: `${repo}/pullrequests/${id[1]}` })).description));
    },
    async setBody(url, bodyFile) {
      const id = url.match(/\/pull-requests\/(\d+)/);
      if (!id) return { ok: false, error: `${url} is not a Bitbucket pull request's address` };
      const description = await fs.promises.readFile(bodyFile, 'utf8');
      // Bitbucket's update takes the title with the description.
      return call(async (c) => {
        const pr = obj(await c.request({ method: 'GET', pathAndQuery: `${repo}/pullrequests/${id[1]}` }));
        await c.request({ method: 'PUT', pathAndQuery: `${repo}/pullrequests/${id[1]}`, body: { title: str(pr.title), description } });
        return true as const;
      });
    },
    async search(term) {
      const q = encodeURIComponent(`title ~ ${quoted(term)} OR description ~ ${quoted(term)}`);
      return call(async (c) => {
        const data = obj(await c.request({ method: 'GET', pathAndQuery: `${repo}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&pagelen=50&q=${q}` }));
        return list(data.values)
          .map(obj)
          .map(
            (p): ChangeRequestItem => ({
              number: Number(p.id) || 0,
              title: str(p.title),
              url: pageOf(p),
              state: str(p.state).toLowerCase(),
              draft: p.draft === true,
              head: str(obj(obj(p.source).branch).name),
              base: str(obj(obj(p.destination).branch).name),
              // Bitbucket says when a PR last changed, not when it merged.
              mergedAt: '',
            })
          );
      });
    },
  };
}

/** A repo's path in Bitbucket's API: `/repositories/<workspace>/<repo>`. */
function repoPath(project: string): string {
  const [workspace, ...rest] = project.split('/');
  return `/repositories/${encodeURIComponent(workspace!)}/${encodeURIComponent(rest.join('/'))}`;
}

interface ReadBitbucketPullRequestArgs {
  client: BitbucketClient;
  project: string;
  n: number;
}

/** A pull request to review: its text and comments, and the branches and commit it is about. */
async function readBitbucketPullRequest({ client, project, n }: ReadBitbucketPullRequestArgs): Promise<ForgePullRequest> {
  const base = `${repoPath(project)}/pullrequests/${n}`;
  const pr = obj(await client.request({ method: 'GET', pathAndQuery: base }));
  // Comments are a ticket's context, not the ticket: a pull request whose comments cannot be read is still read.
  const [comments, notYours] = await Promise.all([
    pages({ client, pathAndQuery: `${base}/comments?pagelen=100` }).then(
      (p) => p.values,
      () => []
    ),
    notYoursOn({ client, base, author: obj(pr.author) }),
  ]);
  return {
    title: str(pr.title),
    url: pageOf(pr) || `https://bitbucket.org/${project}/pull-requests/${n}`,
    body: str(pr.description),
    labels: [],
    comments: comments.filter((c) => c.deleted !== true).map((c) => ({ author: str(obj(c.user).display_name) || 'unknown', created: str(c.created_on), body: str(obj(c.content).raw) })),
    base: str(obj(obj(pr.destination).branch).name),
    head: str(obj(obj(pr.source).branch).name),
    headSha: str(obj(obj(pr.source).commit).hash),
    ...(notYours && { notYours }),
    ...(str(obj(obj(pr.source).repository).full_name).toLowerCase() !== str(obj(obj(pr.destination).repository).full_name).toLowerCase() && { fork: true as const }),
  };
}

/**
 * Why a pull request is not yours on Bitbucket, by account: you (the token's) did not open it, or one of its commits
 * is not linked to your account. Undefined: it is yours.
 */
async function notYoursOn({ client, base, author }: { client: BitbucketClient; base: string; author: Record<string, unknown> }): Promise<string | undefined> {
  try {
    const [me, commits] = await Promise.all([client.request({ method: 'GET', pathAndQuery: '/user' }), pages({ client, pathAndQuery: `${base}/commits?pagelen=100` })]);
    const id = str(obj(me).account_id);
    if (!id) return 'who you are on Bitbucket could not be read';
    if (str(author.account_id) !== id) return `${str(author.display_name) || 'someone else'} opened it`;
    // One not read could be anyone's.
    if (!commits.complete) return `it has more than ${MAX_PAGES * 100} commits, and not all of them could be read`;
    const others = commits.values.map((c) => obj(c.author)).filter((a) => str(obj(a.user).account_id) !== id).map((a) => str(obj(a.user).display_name) || str(a.raw) || 'unknown');
    return others.length ? `it has commits by ${[...new Set(others)].join(', ')}` : undefined;
  } catch {
    return 'who you are on Bitbucket, or who made its commits, could not be read';
  }
}

interface PostBitbucketReviewArgs {
  client: BitbucketClient;
  project: string;
  n: number;
  post: ReviewPost;
}

/** Each line comment on its own, then the summary, which lists the ones a line refused. */
async function postBitbucketReview({ client, project, n, post }: PostBitbucketReviewArgs): Promise<Posted> {
  const endpoint = `${repoPath(project)}/pullrequests/${n}/comments`;
  const missed: InlineComment[] = [];
  for (const c of post.inline) {
    try {
      await client.request({ method: 'POST', pathAndQuery: endpoint, body: { content: { raw: c.body }, inline: { path: c.path, to: c.line } } });
    } catch {
      missed.push(c);
    }
  }
  const summary = obj(await client.request({ method: 'POST', pathAndQuery: endpoint, body: { content: { raw: post.summary(missed) } } }));
  return { url: pageOf(summary) || `https://bitbucket.org/${project}/pull-requests/${n}`, inline: post.inline.length - missed.length };
}

interface PostBitbucketSummaryArgs {
  client: BitbucketClient;
  project: string;
  n: number;
  body: string;
  /** What opens the comment of an earlier review, which this one replaces. */
  marker: string;
}

/** Posts the review as one comment, or puts it in place of the one an earlier review of yours posted. */
async function postBitbucketSummary({ client, project, n, body, marker }: PostBitbucketSummaryArgs): Promise<string> {
  const endpoint = `${repoPath(project)}/pullrequests/${n}/comments`;
  const me = await client.request({ method: 'GET', pathAndQuery: '/user' });
  const id = str(obj(me).account_id);
  const isMine = (c: Record<string, unknown>): boolean => !c.deleted && !c.inline && str(obj(c.user).account_id) === id && str(obj(c.content).raw).startsWith(marker);
  // Newest first: the page with yours is the last one read.
  const comments = await pages({ client, pathAndQuery: `${endpoint}?pagelen=100&sort=-created_on`, until: (page) => page.some(isMine) });
  const mine = comments.values.find(isMine);
  const cid = mine && (typeof mine.id === 'number' || typeof mine.id === 'string') ? String(mine.id) : '';
  const res = obj(await client.request({ method: cid ? 'PUT' : 'POST', pathAndQuery: cid ? `${endpoint}/${cid}` : endpoint, body: { content: { raw: body } } }));
  return pageOf(res) || `https://bitbucket.org/${project}/pull-requests/${n}`;
}

export type { BitbucketAuth };
export { BitbucketClient, BitbucketError, bitbucketRequests, postBitbucketReview, postBitbucketSummary, readBitbucketPullRequest };
