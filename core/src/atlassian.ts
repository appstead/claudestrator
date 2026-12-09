// Atlassian's REST API, as much of it as a task reads and writes: Jira Cloud v3 (an issue, its children, a comment)
// and Confluence Cloud v2 (a page). What it answers is read a field at a time, and an error never carries the token.
import { adfToText, storageToText } from './adf';
import { ATTEMPTS, RETRY_STATUS, RETRY_STATUS_POST, retryAfterMs } from './http';
import type { ChildIssue } from './types';

/** A Jira issue key: a project key (a capital letter, then capitals, digits or `_`) and a number, `CP-12`, `MY_PROJ-3`. */
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

/**
 * Child issues as an agent or a search hands them back, narrowed: each with a Jira key, once, the rest of the fields
 * as text (a missing summary or type is empty), `done` only when it says so.
 */
function childIssues(raw: unknown): ChildIssue[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ChildIssue[] = [];
  for (const v of raw as unknown[]) {
    if (typeof v !== 'object' || v === null) continue;
    const r = v as Record<string, unknown>;
    const key = typeof r.key === 'string' ? r.key.trim().toUpperCase() : '';
    if (!JIRA_KEY.test(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, summary: typeof r.summary === 'string' ? r.summary.trim() : '', type: typeof r.type === 'string' ? r.type.trim() : '', done: r.done === true });
  }
  return out;
}

/** Minimal REST client: Jira Cloud v3 and Confluence Cloud v2, plus Jira comments. */
interface AtlassianAuth {
  site: string;
  email: string;
  token: string;
}

type FetchImpl = typeof globalThis.fetch;

interface ClientOptions {
  fetch?: FetchImpl;
  /** How long one request may take. */
  timeoutMs?: number;
  /** Waits between attempts; tests pass one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/** A failed REST call. `status` is the HTTP status, or null when no answer came; the message says what to do about it. */
class AtlassianError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'AtlassianError';
    this.status = status;
  }
}

const SETTINGS = 'Settings → Jira & Confluence';

/** What a refusal means: the token, the account's access, or an issue or page that is not there for it. */
function refusal(status: number, site: string): string {
  switch (status) {
    case 401:
      return `${site} refused the API token: it may have expired, been revoked or belong to another email. Create a new one at id.atlassian.com and save it in ${SETTINGS}`;
    case 403:
      return `the API token's account has no access to this on ${site}: ask a Jira or Confluence admin for it`;
    case 404:
      return `there is no such issue or page on ${site}, or the API token's account cannot see it`;
    default:
      return '';
  }
}

/**
 * Why a request got no answer. Node's fetch says only "fetch failed" and keeps the reason in `cause`: a site that is
 * not there (ENOTFOUND), a refused connection, a certificate this machine does not trust.
 */
function unreachable(e: Error, host: string): string {
  const cause = (e as { cause?: unknown }).cause;
  const c = cause && typeof cause === 'object' ? (cause as { code?: unknown; message?: unknown; errors?: unknown }) : {};
  const code = typeof c.code === 'string' ? c.code : '';
  // Every address refused: an AggregateError with no message of its own.
  const first = Array.isArray(c.errors) && c.errors[0] instanceof Error ? c.errors[0].message : '';
  const detail = (typeof c.message === 'string' && c.message) || first;
  const why = detail && code && !detail.includes(code) ? `${code}: ${detail}` : detail || code;
  const hint = /^(ENOTFOUND|EAI_AGAIN)$/.test(code)
    ? `: is the site right? (${SETTINGS})`
    : /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(code)
      ? ': its certificate is not trusted here (a proxy that inspects HTTPS?)'
      : '';
  return `the connection to ${host} failed: ${e.message}${why ? ` (${why})` : ''}${hint}`;
}

/** The Jira and Confluence replies, as far as this client reads them. */
/** The most pages of a search that are followed: a bound on a server that never says it is done. */
const MAX_SEARCH_PAGES = 20;

/**
 * Reads a reply of Atlassian's REST API a field at a time: a field of another type than the one expected is not there,
 * so a server that answers oddly makes a ticket with less in it, never a TypeError.
 */
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** A Jira description or comment: Markdown already (Server), or ADF (Cloud). */
const jiraText = (v: unknown): string => (typeof v === 'string' ? v : v ? adfToText(v) : '');

interface RequestArgs {
  method: string;
  pathAndQuery: string;
  body?: unknown | undefined;
}

class AtlassianClient {
  auth: AtlassianAuth;
  base: string;
  fetch: FetchImpl;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;

  constructor(auth: AtlassianAuth, { fetch = globalThis.fetch, timeoutMs = 30000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: ClientOptions = {}) {
    this.auth = auth;
    this.base = `https://${auth.site.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
    this.fetch = fetch;
    this.timeoutMs = timeoutMs;
    this.sleep = sleep;
  }

  get site(): string {
    return this.base.slice('https://'.length);
  }

  /**
   * One REST call with a timeout. A GET is tried again after a network error, a timeout or a "try later" status;
   * a POST only after a status that says the server did not handle it.
   */
  async request({ method, pathAndQuery, body }: RequestArgs): Promise<unknown> {
    const retryable = method === 'GET' ? RETRY_STATUS : RETRY_STATUS_POST;
    const credentials = Buffer.from(`${this.auth.email}:${this.auth.token}`).toString('base64');
    // What goes into an error never carries the token, whatever a server or a library put in its text (an API token is
    // long: a short one is a test's, and hiding every "t" would garble the message).
    const fail = (what: string, status: number | null): AtlassianError =>
      new AtlassianError(`${method} ${pathAndQuery}: ${[this.auth.token, credentials].reduce((m, secret) => (secret.length >= 8 ? m.split(secret).join('***') : m), what)}`, status);
    for (let attempt = 1; ; attempt++) {
      const backoff = 1000 * 2 ** (attempt - 1);
      let res: Response;
      let data: unknown;
      try {
        res = await this.fetch(`${this.base}${pathAndQuery}`, {
          method,
          headers: {
            Authorization: `Basic ${credentials}`,
            Accept: 'application/json',
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        // The body is read under the same timeout as the request: a server that stops mid-answer fails here, like any other.
        if (res.ok) data = await res.json();
      } catch (e) {
        const timedOut = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError';
        if (method === 'GET' && attempt < ATTEMPTS) {
          await this.sleep(backoff);
          continue;
        }
        if (e instanceof SyntaxError) throw fail(`${this.site} answered with something that is not JSON`, null);
        throw fail(timedOut ? `${this.site} gave no answer in ${Math.round(this.timeoutMs / 1000)}s` : unreachable(e as Error, this.site), null);
      }
      if (!res.ok && retryable.has(res.status) && attempt < ATTEMPTS) {
        await this.sleep(retryAfterMs(res.headers.get('retry-after'), backoff));
        continue;
      }
      if (!res.ok) {
        const hint = refusal(res.status, this.site);
        throw fail(`${res.status}${res.statusText ? ` ${res.statusText}` : ''}${hint ? `: ${hint}` : ''}`, res.status);
      }
      return data;
    }
  }

  async myself(): Promise<{ name: string | undefined; email: string | undefined }> {
    const me = obj(await this.request({ method: 'GET', pathAndQuery: '/rest/api/3/myself' }));
    return { name: str(me.displayName), email: str(me.emailAddress) };
  }

  async addComment(key: string, text: string): Promise<string> {
    const content = text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => ({ type: 'paragraph', content: p.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]) }));
    const id = obj(await this.request({ method: 'POST', pathAndQuery: `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, body: { body: { type: 'doc', version: 1, content } } })).id;
    if (typeof id !== 'string' && typeof id !== 'number') throw new AtlassianError(`POST /rest/api/3/issue/${key}/comment: ${this.site} did not say which comment it made`, null);
    return String(id);
  }

  async issue(key: string) {
    const data = obj(await this.request({ method: 'GET', pathAndQuery: `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,comment,issuelinks,issuetype` }));
    const found = str(data.key);
    if (!found) throw new AtlassianError(`GET /rest/api/3/issue/${key}: ${this.site} answered without the issue`, null);
    const f = obj(data.fields);
    const browse = (k: string): string => `${this.base}/browse/${k}`;
    return {
      key: found,
      url: browse(found),
      summary: str(f.summary) ?? '',
      issueType: str(obj(f.issuetype).name) ?? '',
      description: jiraText(f.description),
      comments: list(obj(f.comment).comments).map((raw) => {
        const c = obj(raw);
        return { author: str(obj(c.author).displayName) ?? 'unknown', created: str(c.created) ?? '', body: jiraText(c.body) };
      }),
      links: list(f.issuelinks).flatMap((raw) => {
        const l = obj(raw);
        const outward = str(obj(l.outwardIssue).key) !== undefined;
        const other = obj(outward ? l.outwardIssue : l.inwardIssue);
        const otherKey = str(other.key);
        if (!otherKey) return [];
        const type = obj(l.type);
        return [{ key: otherKey, summary: str(obj(other.fields).summary) ?? '', relation: str(outward ? type.outward : type.inward) ?? 'relates to', url: browse(otherKey) }];
      }),
    };
  }

  /** An issue's sub-tasks, or an epic's child issues: `parent = KEY` finds both. */
  async children(key: string): Promise<ChildIssue[]> {
    if (!JIRA_KEY.test(key)) return [];
    const jql = encodeURIComponent(`parent = ${key} ORDER BY key ASC`);
    const issues: unknown[] = [];
    // The search answers a page at a time, with the token of the next one until `isLast`; an epic may have many more than 100.
    let token: string | undefined;
    for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
      const data = obj(await this.request({ method: 'GET', pathAndQuery: `/rest/api/3/search/jql?jql=${jql}&fields=summary,issuetype,status&maxResults=100${token ? `&nextPageToken=${encodeURIComponent(token)}` : ''}` }));
      issues.push(...list(data.issues));
      const next = str(data.nextPageToken);
      token = data.isLast === false || (data.isLast === undefined && next) ? next : undefined;
      if (!token) break;
    }
    // childIssues narrows what each one says.
    return childIssues(
      issues.map((raw) => {
        const i = obj(raw);
        const f = obj(i.fields);
        return { key: i.key, summary: f.summary, type: obj(f.issuetype).name, done: obj(obj(f.status).statusCategory).key === 'done' };
      })
    );
  }

  async page(id: string) {
    const data = obj(await this.request({ method: 'GET', pathAndQuery: `/wiki/api/v2/pages/${encodeURIComponent(id)}?body-format=storage` }));
    const webui = str(obj(data._links).webui);
    return {
      id: typeof data.id === 'string' || typeof data.id === 'number' ? String(data.id) : id,
      title: str(data.title) ?? '',
      url: webui ? `${this.base}/wiki${webui}` : `${this.base}/wiki/pages/${id}`,
      body: storageToText(str(obj(obj(data.body).storage).value) ?? ''),
    };
  }
}

export { AtlassianClient, AtlassianError, JIRA_KEY, childIssues };
