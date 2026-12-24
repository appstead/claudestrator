// Intake: what the user typed → a task source → a ticket every agent reads first.
import { ForgeError, forgeOfHost, issueRef, prRef, readIssue, readPullRequest } from './forge';
import type { Run } from './forge';
import type { BitbucketClient } from './bitbucket';
import { AtlassianError, JIRA_KEY, type AtlassianClient } from './atlassian';
import type { PlanMeta, Source, Spec } from './types';

const FLAG_RE = /(^|\s)--(auto|no|only|key|effort|scenario|repos|base)(?=[\s=]|$)/;
import { BRANCH_PATTERN, SCENARIOS as SCENARIO_NAMES, SCENARIO_ID } from './protocol';

/** What the user typed, split into the description and the flags. */
interface Invocation {
  input: string;
  flags: { no?: string[]; only?: string[] };
  auto: boolean;
  key?: string;
  scenario?: string;
  effort?: Record<string, string>;
  /** `--repos api,web`: the only repos the task may change; the planner picks among them, a pipeline without one works in each. */
  repos?: string[];
  /** `--base release/2.x`: the branch the task's branches start from (and its PRs go into), in each repo where origin has it. */
  base?: string;
}

const FLAG = /^--(auto|no|only|key|effort|scenario|repos|base)(=|$)/;

/** How many words from `i` a flag takes: itself, and its value unless it is --auto or written `--flag=value`. 0: no flag. */
function flagSpan(words: string[], i: number): number {
  const m = (words[i] ?? '').match(FLAG);
  if (!m) return 0;
  return m[1] === 'auto' || m[2] === '=' ? 1 : 2;
}

/**
 * Parses `[flags] <input> [flags]`: `--auto`, `--no X`, `--only X,Y`, `--key=K`, `--effort high` or
 * `--effort developer=high,tester=low`, `--scenario readiness`, `--repos api,web`, `--base release/2.x`. Flags count only in a block at the start or the end
 * of the text; in between they are words of the description ("Add a --key option to the CLI"), which is kept verbatim,
 * line breaks and apostrophes included. `effort` comes back as `{ '*': level, <agent>: level }`; `*` means every agent.
 */
function parseInvocation(line: string): Invocation {
  if (!FLAG_RE.test(line)) return { input: line.trim(), flags: {}, auto: false };
  const found = [...line.matchAll(/\S+/g)];
  const words = found.map((m) => m[0]);
  let lead = 0;
  for (let n = flagSpan(words, 0); n && lead < words.length; n = flagSpan(words, lead)) lead += n;
  let tail = words.length;
  for (let j = Math.min(lead, words.length); j < words.length; j++) {
    if (!flagSpan(words, j)) continue;
    let k = j;
    for (let n = flagSpan(words, k); n && k < words.length; n = flagSpan(words, k)) k += n;
    if (k >= words.length) {
      tail = j;
      break;
    }
  }
  const at = (i: number): number => (i < found.length ? found[i]!.index! : line.length);
  const input = line.slice(at(Math.min(lead, words.length)), at(tail)).trim();
  const tokens = [...words.slice(0, lead), ...words.slice(tail)].map((w) => w.replace(/^(['"])(.*)\1$/, '$2'));
  const no: string[] = [];
  const only: string[] = [];
  let auto = false;
  let key: string | undefined;
  let scenario: string | undefined;
  let base: string | undefined;
  const effort: Record<string, string> = {};
  const repos: string[] = [];
  const list = (v: string | undefined, flag: string): string[] => {
    if (!v) throw new Error(`${flag} needs ${flag === '--repos' ? 'a repo name' : 'an agent name'}`);
    return v.split(',').map((x) => x.trim()).filter(Boolean);
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const eq = t.indexOf('=');
    const [flag, inline] = eq > 0 ? [t.slice(0, eq), t.slice(eq + 1)] : [t, undefined];
    switch (flag) {
      case '--auto':
        auto = true;
        break;
      case '--no':
        no.push(...list(inline ?? tokens[++i], '--no'));
        break;
      case '--only':
        only.push(...list(inline ?? tokens[++i], '--only'));
        break;
      case '--repos':
        repos.push(...list(inline ?? tokens[++i], '--repos'));
        break;
      case '--effort': {
        const v = inline ?? tokens[++i];
        if (!v) throw new Error('--effort needs a level (e.g. high) or agent=level pairs');
        for (const part of v.split(',').map((x) => x.trim()).filter(Boolean)) {
          const [a, b] = part.includes('=') ? part.split('=') : ['*', part];
          effort[a!.trim()] = b!.trim();
        }
        break;
      }
      case '--key':
        key = inline ?? tokens[++i];
        if (!key) throw new Error('--key needs a value');
        break;
      case '--scenario':
        scenario = inline ?? tokens[++i];
        if (!SCENARIO_ID.test(scenario || '')) throw new Error(`--scenario names a scenario, e.g. ${SCENARIO_NAMES.join(', ')} or one of your own`);
        break;
      case '--base':
        base = inline ?? tokens[++i];
        if (!base || !BRANCH_PATTERN.test(base)) throw new Error('--base names the branch the task starts from, e.g. --base release/2.x');
        break;
    }
  }
  return { input, flags: { ...(no.length && { no }), ...(only.length && { only }) }, auto, ...(key && { key }), ...(scenario && { scenario }), ...(Object.keys(effort).length && { effort }), ...(repos.length && { repos: [...new Set(repos)] }), ...(base && { base }) };
}

const AUDIT_WORDS = /аудит|\baudit|\bвузьк\w* місц|bottleneck/i;
const READINESS_WORDS = /готовн|\breadiness\b|\bis it (done|ready)\b|acceptance criteria|критері\w*\s+(приймання|прийняття)|критерии\s+приемки|definition of done/i;

/** What the words ask for: an audit, a readiness check, or (by default) delivering the change. */
function detectScenario(text: string): string {
  if (AUDIT_WORDS.test(text)) return 'audit';
  if (READINESS_WORDS.test(text)) return 'readiness';
  return 'deliver';
}

/** Look like Jira keys, are not. */
const NOT_A_KEY = /^(UTF|ISO|SHA|RFC|HTTP|TLS|SSL|ES|MD|AES|RSA|CVE|GPT|COVID|IPV|IP|X)-/;

/**
 * What the input names before the workspace's repos are asked: a source, or an issue of a project not yet known
 * (`#12`, `owner/name#12`), which the engine finds on the forge of the repos' origins.
 */
type Classified = Source | { kind: 'issue'; number: number; project?: string };

/** `#12` or `owner/name#12` (`group/sub/name#12` on GitLab), and nothing else. */
const ISSUE_REF = /^(?:([\w.-]+(?:\/[\w.-]+)+))?#(\d+)$/;

/**
 * A bare key, a Jira link (browse or `selectedIssue=`), a Confluence page link, a GitHub, GitLab or Linear issue link,
 * an issue reference (`#12`, `owner/name#12`), or else plain text.
 * With `embedded`, a sentence that names exactly one issue ("CP-123 check it is ready") is that issue, and the rest of
 * the words come back as `note`. `projects` narrows which keys count.
 */
function classifyInput(input: string, { embedded = false, projects = [] }: { embedded?: boolean; projects?: string[] } = {}): Classified {
  const text = input.trim();
  if (JIRA_KEY.test(text)) return { kind: 'jira', key: text };
  const ref = text.match(ISSUE_REF);
  if (ref && Number(ref[2]) > 0) return { kind: 'issue', number: Number(ref[2]), ...(ref[1] && { project: ref[1] }) };
  if (embedded && !/^https?:\/\/\S+$/.test(text)) {
    const hit = embeddedIssue(text, projects);
    if (hit) return hit;
  }
  let url: URL | null = null;
  try {
    if (/^https?:\/\/\S+$/.test(text)) url = new URL(text);
  } catch {
    url = null;
  }
  if (url) {
    const browse = url.pathname.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/);
    const selected = url.searchParams.get('selectedIssue');
    const key = (browse && browse[1]) || (selected && JIRA_KEY.test(selected) ? selected : undefined);
    if (key) return { kind: 'jira', key, site: url.host };
    const page = url.pathname.match(/\/wiki\/.*\/pages\/(\d+)/);
    // A page id is digits: from the path, or a `?pageId=` that is one (it becomes part of the task id).
    const query = url.searchParams.get('pageId');
    const pageId = (page && page[1]) || (query && /^\d+$/.test(query) ? query : undefined);
    if (url.pathname.startsWith('/wiki/') && pageId) return { kind: 'confluence', pageId, url: text };
    const issue = forgeIssue(url);
    if (issue) return issue;
  }
  return { kind: 'text', text };
}

/**
 * A forge's or Linear's issue link: `https://github.com/owner/name/issues/12`, `https://<host>/group/name/-/issues/12`
 * (GitLab's `/-/` is its own, on any host; `/-/work_items/12` too), `https://linear.app/<team>/issue/ENG-12/<slug>`.
 * Or a pull request to review: `https://github.com/owner/name/pull/12`, `https://<host>/group/name/-/merge_requests/7`,
 * `https://bitbucket.org/<workspace>/<repo>/pull-requests/3`, also on one of its tabs (`/files`, `/diffs`).
 */
function forgeIssue(url: URL): Source | null {
  if (!/^https?:$/.test(url.protocol)) return null;
  // `www.github.com` is github.com (it sends you there), and so for GitLab's own.
  const host = url.host.toLowerCase().replace(/^www\.(?=(github|gitlab)\.com$)/, '');
  const path = decoded(url.pathname).replace(/\/+$/, '');
  const ghPr = path.match(/^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:\/[\w-]*)?$/);
  if (ghPr && forgeOfHost(host) === 'github') return { kind: 'pr', forge: 'github', host, project: ghPr[1]!, number: Number(ghPr[2]) };
  const glMr = path.match(/^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/[\w-]*)?$/);
  if (glMr) return { kind: 'pr', forge: 'gitlab', host, project: glMr[1]!, number: Number(glMr[2]) };
  const bbPr = path.match(/^\/([\w.-]+\/[\w.-]+)\/pull-requests\/(\d+)(?:\/[\w-]*)?$/);
  if (bbPr && forgeOfHost(host) === 'bitbucket') return { kind: 'pr', forge: 'bitbucket', host, project: bbPr[1]!, number: Number(bbPr[2]) };
  const linear = path.match(/^\/[\w.-]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/|$)/);
  if (linear && /(^|\.)linear\.app$/.test(host)) return { kind: 'linear', key: linear[1]!.toUpperCase(), url: url.href };
  const gitlab = path.match(/^\/(.+?)\/-\/(?:issues|work_items)\/(\d+)$/);
  if (gitlab) return { kind: 'gitlab', host, project: gitlab[1]!, number: Number(gitlab[2]) };
  const github = path.match(/^\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/);
  if (github && forgeOfHost(host) === 'github') return { kind: 'github', host, repo: github[1]!, number: Number(github[2]) };
  return null;
}

/** A path with its escapes undone; one with a stray `%` (`/100%/b`) as it is, which no forge's link has. */
function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Whether a Jira key's project is one of `allowed`, written in any case; an empty list allows every project. */
function projectAllowed(key: string, allowed: readonly string[]): boolean {
  const project = key.split('-')[0]!.toUpperCase();
  return !allowed.length || allowed.some((p) => p.trim().toUpperCase() === project);
}

function embeddedIssue(text: string, projects: string[]): Source | null {
  const keys = new Map<string, Extract<Source, { kind: 'jira' }> & { raw: string }>();
  for (const m of text.matchAll(/https?:\/\/\S+/g)) {
    const c = classifyInput(m[0].replace(/[).,;]+$/, ''));
    if (c.kind === 'jira') keys.set(c.key, { ...c, raw: m[0] });
  }
  if (!keys.size) {
    for (const m of text.matchAll(/(?<![\w/$-])([A-Z][A-Z0-9_]+-\d+)(?![\w-])/g)) {
      const key = m[1]!;
      if (NOT_A_KEY.test(key) || !projectAllowed(key, projects)) continue;
      keys.set(key, { kind: 'jira', key, raw: key });
    }
  }
  if (keys.size !== 1) return null;
  const [{ raw, ...source }] = keys.values() as unknown as [Extract<Source, { kind: 'jira' }> & { raw: string }];
  const note = text.split(raw).join(' ').replace(/[ \t]+/g, ' ').replace(/^[\s:,.;-]+|[\s:,.;-]+$/g, '').trim();
  return { ...source, ...(note && { note }) };
}

const pad = (n: number): string => String(n).padStart(2, '0');
const stamp = (now: Date): string => `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
const SCENARIO_SUFFIX: Record<string, string> = { readiness: 'check', audit: 'audit' };

interface DeriveTaskIdArgs {
  source: Source;
  now: Date;
  scenario?: string | undefined;
}

/**
 * Jira and Linear → the key, Confluence → `DOC-<pageId>`, a GitHub or GitLab issue → `<repo>-<number>` (`api-12`),
 * text → `T-<YYYYMMDD-HHMM>` (UTC).
 * A report scenario gets its own id next to the delivery task: `CP-1-check`, `CHECK-<stamp>`, `AUDIT-<stamp>`.
 */
function deriveTaskId({ source, now, scenario = 'deliver' }: DeriveTaskIdArgs): string {
  const suffix = SCENARIO_SUFFIX[scenario];
  const id = (base: string): string => (suffix ? `${base}-${suffix}` : base);
  switch (source.kind) {
    case 'jira':
    case 'linear':
      return id(source.key);
    case 'confluence':
      return id(`DOC-${source.pageId}`);
    case 'github':
    case 'gitlab':
      return id(`${repoSlug(source.kind === 'github' ? source.repo : source.project)}-${source.number}`);
    case 'pr':
      return id(`${repoSlug(source.project)}-${source.forge === 'gitlab' ? 'mr' : 'pr'}-${source.number}`);
    case 'text':
      return suffix ? `${suffix.toUpperCase()}-${stamp(now)}` : `T-${stamp(now)}`;
  }
}

/** A project's last path segment as a task id may start with it: `acme/api` → `api`. */
function repoSlug(project: string): string {
  return project.split('/').pop()!.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'issue';
}

/**
 * How the task's issue is written where people refer to it: `CP-12`, `ENG-7`, `owner/name#12`, a merge request
 * `group/name!7`; none for text or a page.
 */
function sourceRef(source: Source): string | undefined {
  switch (source.kind) {
    case 'jira':
    case 'linear':
      return source.key;
    case 'github':
    case 'gitlab':
      return issueRef(source);
    case 'pr':
      return prRef(source);
    case 'confluence':
    case 'text':
      return undefined;
    default: {
      // A new kind is named above; the compiler says so here. One from an older log refers to nothing.
      const unhandled: never = source;
      return unhandled && undefined;
    }
  }
}

/** The task's source in a sentence: `CP-12`, `owner/name#12`, `the Confluence page`, `the description`. */
const sourceName = (source: Source): string => sourceRef(source) ?? (source.kind === 'confluence' ? 'the Confluence page' : 'the description');

/** Why a ticket could not be read; a forge's own (gh, glab) pass through. */
type IntakeErrorCode = 'atlassian_auth' | 'atlassian_not_configured' | 'fetch_failed' | 'linear_mcp' | 'other_site' | 'project_not_allowed' | ForgeError['code'];

class IntakeError extends Error {
  code: IntakeErrorCode;

  constructor(code: IntakeErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The most of a ticket's description, and of its comments, that goes into the ticket every agent reads first. */
const MAX_DESCRIPTION = 40000;
const MAX_CONTEXT = 20000;

interface HeadArgs {
  text: string;
  max: number;
  what: string;
}

interface TailArgs {
  text: string;
  max: number;
  what: string;
}

/**
 * A ticket every agent of the task reads, and every replay of its state carries: a description cut at its end, the
 * comments from their end (the latest say most), each saying so. Hundreds of bot comments cost every agent tokens.
 */
function capSpec(spec: Spec): Spec {
  const head = ({ text, max, what }: HeadArgs): string => (text.length <= max ? text : `${text.slice(0, max)}\n\n[${text.length - max} more characters of the ${what} are left out here: read the rest where the ticket is]`);
  const tail = ({ text, max, what }: TailArgs): string => (text.length <= max ? text : `[${text.length - max} characters of the ${what} before this are left out here: read them where the ticket is]\n\n${text.slice(-max)}`);
  return {
    ...spec,
    description: head({ text: spec.description, max: MAX_DESCRIPTION, what: 'description' }),
    ...(spec.context !== undefined && { context: tail({ text: spec.context, max: MAX_CONTEXT, what: 'comments' }) }),
  };
}

interface IntakeOptions {
  allowedProjects?: string[] | undefined;
  atlassian?: AtlassianClient | null | undefined;
  /** How `gh` and `glab` run, for a GitHub or GitLab issue or pull request. */
  run?: Run | undefined;
  /** Bitbucket Cloud's client, for one of its pull requests. */
  bitbucket?: BitbucketClient | null | undefined;
  /** The workspace's repo a pull request is on (the engine finds it by the repos' origins). */
  prRepo?: string | undefined;
}

interface RunIntakeArgs {
  taskId: string;
  source: Source;
  opts?: IntakeOptions | undefined;
}

/** Turns a classified source into a task spec. Refuses disallowed Jira projects before any request is made. */
async function runIntake({ taskId, source, opts = {} }: RunIntakeArgs): Promise<Spec> {
  switch (source.kind) {
    case 'text':
      return fromText(taskId, source);
    case 'github':
    case 'gitlab':
      return fromForge({ taskId, source, run: opts.run });
    case 'linear':
      throw new IntakeError('linear_mcp', `${source.key} is read through a Linear MCP server, not here`);
    case 'pr':
      return fromPullRequest({ taskId, source, opts });
    case 'jira': {
      const allowed = opts.allowedProjects ?? [];
      if (!projectAllowed(source.key, allowed)) {
        throw new IntakeError('project_not_allowed', `Jira project ${source.key.split('-')[0]!} is not allowed (allowed: ${allowed.join(', ')})`);
      }
      const client = requireClient(opts, source);
      const issue = await attempt(() => client.issue(source.key));
      // The ticket reads without them: a search Jira refuses (an older server) only means it does not split.
      const children = await client.children(source.key).catch(() => []);
      const context = issue.comments.length
        ? `## Comments\n\n${issue.comments.map((c) => `**${c.author}** (${c.created.slice(0, 10)}):\n${c.body}`).join('\n\n')}`
        : undefined;
      return {
        id: taskId,
        source: { ...source, site: source.site ?? client.site },
        title: `${issue.key} ${issue.summary}`.trim(),
        description: issue.description,
        acceptanceCriteria: extractAcceptanceCriteria(issue.description),
        links: [{ title: issue.key, url: issue.url }, ...issue.links.map((l) => ({ title: `${l.relation} ${l.key}: ${l.summary}`, url: l.url }))],
        ...(context && { context }),
        ...(issue.issueType && { issueType: issue.issueType }),
        children,
      };
    }
    case 'confluence': {
      const client = requireClient(opts, source);
      const page = await attempt(() => client.page(source.pageId));
      return {
        id: taskId,
        source,
        title: page.title,
        description: page.body,
        acceptanceCriteria: extractAcceptanceCriteria(page.body),
        links: [{ title: page.title, url: page.url }],
      };
    }
    default: {
      const unhandled: never = source;
      throw new IntakeError('fetch_failed', `unknown source ${(unhandled as { kind: string }).kind}`);
    }
  }
}

interface FromForgeArgs {
  taskId: string;
  source: Extract<Source, { kind: 'github' | 'gitlab' }>;
  run: Run | undefined;
}

/** A GitHub or GitLab issue, read with gh or glab under your login: its body is the description, its comments the context. */
async function fromForge({ taskId, source, run }: FromForgeArgs): Promise<Spec> {
  if (!run) throw new IntakeError('fetch_failed', `${issueRef(source)} cannot be read here`);
  let issue;
  try {
    issue = await readIssue(source, run);
  } catch (e) {
    if (e instanceof ForgeError) throw new IntakeError(e.code, e.message);
    throw e;
  }
  const parts = [
    ...(issue.labels.length ? [`## Labels\n\n${issue.labels.join(', ')}`] : []),
    ...(issue.comments.length ? [`## Comments\n\n${issue.comments.map((c) => `**${c.author}** (${c.created.slice(0, 10)}):\n${c.body}`).join('\n\n')}`] : []),
  ];
  return {
    id: taskId,
    source,
    title: issue.title.trim() || issueRef(source),
    description: issue.body,
    acceptanceCriteria: extractAcceptanceCriteria(issue.body),
    links: [{ title: issueRef(source), url: issue.url }],
    ...(parts.length && { context: parts.join('\n\n') }),
  };
}

interface FromPullRequestArgs {
  taskId: string;
  source: Extract<Source, { kind: 'pr' }>;
  opts: IntakeOptions;
}

/**
 * A pull request to review: its title and description are the ticket, its comments the context, and where it comes
 * from and goes to (with the commit reviewed) what the engine checks out and comments on.
 */
async function fromPullRequest({ taskId, source, opts }: FromPullRequestArgs): Promise<Spec> {
  if (!opts.run || !opts.prRepo) throw new IntakeError('fetch_failed', `${prRef(source)} cannot be read here`);
  let pr;
  try {
    pr = await readPullRequest({ src: source, run: opts.run, bitbucket: opts.bitbucket ?? null });
  } catch (e) {
    if (e instanceof ForgeError) throw new IntakeError(e.code, e.message);
    throw e;
  }
  const context = pr.comments.length ? `## Comments\n\n${pr.comments.map((c) => `**${c.author}** (${c.created.slice(0, 10)}):\n${c.body}`).join('\n\n')}` : undefined;
  return {
    id: taskId,
    source,
    title: pr.title.trim() || prRef(source),
    description: pr.body,
    acceptanceCriteria: extractAcceptanceCriteria(pr.body),
    links: [{ title: prRef(source), url: pr.url }],
    ...(context && { context }),
    pr: { url: pr.url, repo: opts.prRepo, base: pr.base, head: pr.head, headSha: pr.headSha, ...(pr.baseSha && { baseSha: pr.baseSha }), ...(pr.startSha && { startSha: pr.startSha }), ...(pr.fork && { fork: true }), ...(pr.notYours && { notYours: pr.notYours }) },
  };
}

function fromText(taskId: string, source: Extract<Source, { kind: 'text' }>): Spec {
  const firstLine = source.text.split('\n').find((l) => l.trim()) || source.text;
  const clean = firstLine.trim().replace(/^#+\s*/, '');
  const title = clean.length > 80 ? `${clean.slice(0, 77).trimEnd()}...` : clean;
  return { id: taskId, source, title, description: source.text, acceptanceCriteria: extractAcceptanceCriteria(source.text), links: [] };
}

function requireClient(opts: { atlassian?: AtlassianClient | null | undefined }, source: Source): AtlassianClient {
  if (!opts.atlassian) throw new IntakeError('atlassian_not_configured', 'Connect Atlassian in Claudestrator settings (site, email, API token) to read Jira and Confluence');
  const other = otherSite(source, opts.atlassian.site);
  if (other) throw new IntakeError('other_site', `${source.kind === 'jira' ? source.key : 'The page'} is on ${other}, and the API token is for ${opts.atlassian.site}: reading it there would read another issue or page`);
  return opts.atlassian;
}

/**
 * The site a pasted Jira or Confluence link is on when it is not `site` (the one the API token is for), or null. The
 * same key on another site is another issue: read or commented on with that token, it would be the wrong one.
 */
function otherSite(source: Classified, site: string): string | null {
  const host = (s: string): string => s.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0]!.toLowerCase();
  const own = source.kind === 'jira' ? source.site : source.kind === 'confluence' ? source.url : undefined;
  return own && host(own) !== host(site) ? host(own) : null;
}

/** A REST read that failed: `atlassian_auth` when the site refused the API token (the MCP reader may still get in), else `fetch_failed`. */
async function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AtlassianError && e.status === 401) throw new IntakeError('atlassian_auth', e.message);
    throw new IntakeError('fetch_failed', (e as Error).message || String(e));
  }
}

/** `ticket.md`: what every agent reads first. */
function renderTicket(spec: Spec): string {
  const parts = [`# ${spec.title}`, spec.description || '_No description._'];
  parts.push('## Acceptance criteria', spec.acceptanceCriteria.length ? spec.acceptanceCriteria.map((c) => `- ${c}`).join('\n') : '_None given._');
  if (spec.request) parts.push('## What the user asked', spec.request);
  if (spec.links.length) parts.push('## Links', spec.links.map((l) => `- [${l.title}](${l.url})`).join('\n'));
  // A task that splits and still goes on as one knows the parts others take up.
  if (spec.children && spec.children.length) parts.push('## Sub-tasks', spec.children.map((c) => `- ${c.key} ${c.summary}${c.type ? ` (${c.type}${c.done ? ', done' : ''})` : c.done ? ' (done)' : ''}`).join('\n'));
  if (spec.context) parts.push(spec.context);
  return `${parts.join('\n\n')}\n`;
}

/**
 * A line that names the acceptance criteria and nothing else: a heading, a bold or italic line, or plain words, with a
 * colon inside or outside the emphasis (`## Acceptance criteria`, `**Acceptance criteria:**`, `AC:`, `Definition of done`).
 * Both patterns take a trimmed line, and have one `\s*` in a row, so a long run of spaces costs no backtracking.
 */
const AC_HEADING = /^(?:#{1,6}\s*)?(?:\*{1,2}|_{1,2})?(?:acceptance criteri(?:a|on)|definition of done|critères d'acceptation|критерії (?:приймання|прийняття)|критерии приемки|ac|dod)\s*:?(?:\*{1,2}|_{1,2})?:?$/i;
/** Where the next part of a ticket starts: a heading, a line that is all bold (`**Notes**`, `**Notes:**`), a rule. */
const SECTION_END = /^(?:#{1,6}\s|(\*\*|__)(?:(?!\1).)+\1\s*:?$|-{3,}$)/;
const ITEM = /^\s*(?:[-*•]|\d+[.)]|\[[ xX]\])\s+(.*)$/;

/**
 * The criteria under an "Acceptance criteria" heading: its list, or the lines of its paragraphs when it has no list.
 * The section ends at the next heading or bold line, or at a paragraph after its list. A list that comes only after two
 * paragraphs is another part's, named by the last of them ("Notes"), and not taken. [] when the ticket has no such heading.
 */
function extractAcceptanceCriteria(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => AC_HEADING.test(l.trim()));
  if (start === -1) return [];
  const items: string[] = [];
  const paragraphs: string[][] = [];
  let gap = true;
  for (const line of lines.slice(start + 1)) {
    if (SECTION_END.test(line.trim())) break;
    const empty = line.trim() === '';
    const m = line.match(ITEM);
    if (m) {
      if (!items.length && paragraphs.length > 1) {
        paragraphs.pop();
        break;
      }
      items.push(m[1]!.replace(/^\[[ xX]\]\s*/, '').trim());
    } else if (empty) {
      // A blank line between list items or before an item's indented continuation keeps the list going.
    } else if (items.length) {
      if (!/^\s{2,}/.test(line)) break;
      items[items.length - 1] += ` ${line.trim()}`;
    } else if (gap) paragraphs.push([line.trim()]);
    else paragraphs[paragraphs.length - 1]!.push(line.trim());
    gap = empty;
  }
  return (items.length ? items : paragraphs.flat()).filter(Boolean);
}

interface PlanFromTicketArgs {
  spec: Pick<Spec, 'title' | 'source'>;
  input: string;
  repos: string[];
}

/**
 * The plan of a pipeline without a planner, from the ticket: its repos, a type and a branch slug from the title (latin
 * letters and digits; `change` when the title has none), and the title as the commit subject. A Jira ticket's title
 * starts with its key (`CP-12 Fix login`), which the branch (`fix/CP-12-…`) and the PR title (`… (CP-12)`) have
 * already: the slug and the subject take the summary after it.
 */
function planFromTicket({ spec, input, repos }: PlanFromTicketArgs): PlanMeta {
  const summary = spec.source.kind === 'jira' || spec.source.kind === 'linear' ? withoutKey(spec.title, spec.source.key) : spec.title;
  const title = summary.replace(/\s+/g, ' ').trim().slice(0, 100);
  const slug =
    title
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40)
      .replace(/^-+|-+$/g, '') || 'change';
  const type = /\b(fix(es|ed)?|bugs?|bugfix|hotfix|regression)\b/i.test(`${title} ${input}`) || /виправ|помилк|баг/i.test(`${title} ${input}`) ? 'fix' : 'feat';
  return { type, slug, ...(title && { title }), repos: repos.map((name) => ({ name, mode: 'full' as const })), openQuestions: [] };
}

/** A title without the issue key it starts with: `CP-12 Fix login`, `[CP-12] Fix login`, `CP-12: Fix login` → `Fix login`. */
function withoutKey(title: string, key: string): string {
  const t = title.trim();
  const at = t.startsWith(`[${key}]`) ? key.length + 2 : t.startsWith(key) ? key.length : 0;
  if (!at || /[\w-]/.test(t.charAt(at))) return t;
  return t.slice(at).replace(/^[\s:–—-]+/, '');
}

export type { Classified, IntakeErrorCode, Invocation };
export {
  capSpec,
  planFromTicket,
  parseInvocation,
  detectScenario,
  classifyInput,
  deriveTaskId,
  sourceRef,
  sourceName,
  IntakeError,
  runIntake,
  renderTicket,
  extractAcceptanceCriteria,
  otherSite,
  projectAllowed,
};
