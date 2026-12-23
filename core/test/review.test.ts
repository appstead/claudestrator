// A pull request's review: which findings land on its lines, the links that name one, reading and posting it on GitLab
// and Bitbucket, and the task's states from the review to the post.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { REVIEW_MARKER, changedLines, placeFindings, postPreview, reviewPost, summaryPost } from '../src/review';
import { redact, secretValues } from '../src/secrets';
import { postReview, postSummary, prFetchRef, prRef, readPullRequest, type PostedComments, type Run } from '../src/forge';
import { BitbucketClient } from '../src/bitbucket';
import { classifyInput, deriveTaskId, sourceRef } from '../src/intake';
import { replay, transition, nextAction } from '../src/machine';
import { outline } from '../src/pipeline';
import type { ExecResult } from '../src/git';
import type { EventOf, OrchEvent, PullRequestInfo, RecordedVerdict, Source, StoredPipeline } from '../src/types';

const DIFF = `################ api (acme/api#12: feat/cap → main, at abc)
diff --git a/src/cap.js b/src/cap.js
new file mode 100644
--- /dev/null
+++ b/src/cap.js
@@ -0,0 +1,3 @@
+const CAP = 100;
+function bet(x) { return x; }
+module.exports = { bet, CAP };
diff --git a/src/old.js b/src/old.js
--- a/src/old.js
+++ b/src/old.js
@@ -10,4 +10,4 @@ function a() {
 keep();
-gone();
+added();
 tail();
diff --git a/src/before.js b/src/after.js
similarity index 90%
rename from src/before.js
rename to src/after.js
--- a/src/before.js
+++ b/src/after.js
@@ -3,2 +3,2 @@
 same();
-old();
+renamed();
diff --git a/src/removed.js b/src/removed.js
deleted file mode 100644
--- a/src/removed.js
+++ /dev/null
@@ -1,1 +0,0 @@
-x
`;

interface VerdictArgs {
  agent: string;
  findings: RecordedVerdict['findings'];
  status?: RecordedVerdict['status'] | undefined;
}

const verdict = ({ agent, findings, status = 'changes_requested' }: VerdictArgs): RecordedVerdict => ({ agent, artifact: `reviews/r1/${agent}.md`, status, findings });

test('review: the lines a pull request shows, on its new side, with their numbers before it', () => {
  const files = changedLines(DIFF);
  assert.deepEqual([...files.get('src/cap.js')!.lines], [[1, null], [2, null], [3, null]], 'added: no number before');
  assert.deepEqual([...files.get('src/old.js')!.lines], [[10, 10], [11, null], [12, 12]], 'a line around the change keeps its old number; a removed one has no new number');
  assert.deepEqual(files.get('src/after.js'), { oldPath: 'src/before.js', lines: new Map([[3, 3], [4, null]]) }, 'a renamed file, by its new path, knows its old one');
  assert.equal(files.get('src/cap.js')!.oldPath, 'src/cap.js');
  assert.equal(files.has('src/removed.js'), false, 'a deleted file has no new lines');
});

test('review: a comment on a line the PR did not change names its old number too; you may leave findings out', () => {
  const verdicts = [verdict({ agent: 'reviewer', findings: [
          { severity: 'minor', repo: 'api', file: 'src/old.js', line: 12, problem: 'context line' },
          { severity: 'major', repo: 'api', file: 'src/after.js', line: 4, problem: 'renamed file' },
          { severity: 'minor', repo: 'api', file: 'src/cap.js', line: 1, problem: 'added line' },
        ] })];
  const items = placeFindings({ verdicts, diff: DIFF, repo: 'api' });
  assert.deepEqual(items.map((i) => [i.id, i.inline, i.oldLine ?? null, i.oldPath ?? null]), [['0.1', true, null, 'src/before.js'], ['0.0', true, 12, null], ['0.2', true, null, null]], 'ids stay as recorded; the most severe first');
  const post = reviewPost({ verdicts, summaries: [], diff: DIFF, repo: 'api', omit: ['0.2'] });
  assert.deepEqual(post.inline.map((c) => ({ path: c.path, line: c.line, oldLine: c.oldLine, oldPath: c.oldPath })), [
    { path: 'src/after.js', line: 4, oldLine: undefined, oldPath: 'src/before.js' },
    { path: 'src/old.js', line: 12, oldLine: 12, oldPath: undefined },
  ]);
  assert.doesNotMatch(post.summary([]), /added line/, 'left out: in no comment and not in the summary');
  assert.equal(reviewPost({ verdicts, summaries: [], diff: DIFF, repo: 'api', omit: ['0.0', '0.1', '0.2'] }).inline.length, 0);
});

test("review: a finding on a changed line is a comment there, the rest the summary's, the most severe first", () => {
  const post = reviewPost({
    verdicts: [
      verdict({ agent: 'reviewer', findings: [
                { severity: 'minor', repo: 'api', file: 'api/README.md', line: 4, problem: 'no docs' },
                { severity: 'major', repo: 'api', file: 'src/cap.js', line: 2, problem: 'no cap check', fix: 'check it' },
                { severity: 'blocker', repo: 'api', file: '/ws/.orch/worktrees/T/api/src/old.js', line: 11, problem: 'added() throws' },
                { severity: 'minor', problem: 'a general remark' },
                { severity: 'minor', repo: 'api', file: 'src/old.js', line: 50, problem: 'off the diff' },
              ] }),
      verdict({ agent: 'appsec-reviewer', findings: [{ severity: 'major', repo: 'api', file: './src/cap.js', line: 2, problem: 'x is not validated\nat all' }] }),
    ],
    summaries: [
      { agent: 'reviewer', status: 'changes_requested', summary: 'Two problems.\n\nCo-Authored-By: Claude <noreply@anthropic.com>' },
      { agent: 'appsec-reviewer', status: 'changes_requested', summary: 'One.' },
    ],
    diff: DIFF,
    repo: 'api',
    dir: '/ws/.orch/worktrees/T/api',
    forbidAttribution: true,
  });
  assert.deepEqual(
    post.inline.map((c) => [c.path, c.line]),
    [['src/old.js', 11], ['src/cap.js', 2]],
    'the blocker first; the checkout path and ./ left out'
  );
  assert.equal(post.inline[1]!.body, '**Major:** no cap check\n\n**Fix:** check it\n\n---\n\n**Major:** x is not validated\nat all', 'two on one line share its comment');
  const summary = post.summary([]);
  assert.match(summary, /^## Review\n\n\*\*reviewer\*\* \(changes requested\): Two problems\.\n\n\*\*appsec-reviewer\*\* \(changes requested\): One\.\n\n2 comments on the changed lines\./);
  assert.doesNotMatch(summary, /Co-Authored-By/i, 'no AI credit where the policy forbids it');
  assert.match(summary, /### Findings\n\n- \*\*Minor\*\* `README\.md:4` no docs\n- \*\*Minor\*\* a general remark\n- \*\*Minor\*\* `src\/old\.js:50` off the diff\n/);
  assert.match(post.summary([post.inline[0]!]), /1 comment on the changed lines\.[\s\S]*### On lines that could not take a comment\n\n- `src\/old\.js:11` \*\*Blocker:\*\* added\(\) throws/);
  assert.match(postPreview(post, 'https://github.com/acme/api/pull/12'), /^Posted to https:\/\/github\.com\/acme\/api\/pull\/12 as you choose, not before\.\n\n### On the changed lines\n\n\*\*`src\/old\.js:11`\*\*/);

  const clean = reviewPost({ verdicts: [verdict({ agent: 'reviewer', findings: [], status: 'approved' })], summaries: [{ agent: 'reviewer', status: 'approved', summary: 'Fine.' }], diff: DIFF, repo: 'api' });
  assert.deepEqual(clean.inline, []);
  assert.equal(clean.summary([]), '## Review\n\n**reviewer** (no blocking findings): Fine.\n');
});

test('review: links and references name pull requests on the three forges', () => {
  assert.deepEqual(classifyInput('https://github.com/acme/api/pull/12/files'), { kind: 'pr', forge: 'github', host: 'github.com', project: 'acme/api', number: 12 });
  assert.deepEqual(classifyInput('https://gitlab.acme.com/group/sub/web/-/merge_requests/7'), { kind: 'pr', forge: 'gitlab', host: 'gitlab.acme.com', project: 'group/sub/web', number: 7 });
  assert.deepEqual(classifyInput('https://bitbucket.org/acme/shop/pull-requests/3/diff'), { kind: 'pr', forge: 'bitbucket', host: 'bitbucket.org', project: 'acme/shop', number: 3 });
  assert.equal(classifyInput('https://gitea.acme.com/acme/api/pull/3').kind, 'text', 'a host that is not GitHub');
  const gh: Source = { kind: 'pr', forge: 'github', host: 'github.com', project: 'acme/api', number: 12 };
  const gl: Source = { kind: 'pr', forge: 'gitlab', host: 'gitlab.com', project: 'group/web', number: 7 };
  const bb: Source = { kind: 'pr', forge: 'bitbucket', host: 'bitbucket.org', project: 'acme/shop', number: 3 };
  assert.deepEqual([deriveTaskId({ source: gh, now: new Date() }), deriveTaskId({ source: gl, now: new Date() }), deriveTaskId({ source: bb, now: new Date() })], ['api-pr-12', 'web-mr-7', 'shop-pr-3']);
  assert.deepEqual([sourceRef(gh), sourceRef(gl), prRef(bb)], ['acme/api#12', 'group/web!7', 'acme/shop#3']);
  assert.deepEqual([prFetchRef(gh, { head: 'f' }), prFetchRef(gl, { head: 'f' }), prFetchRef(bb, { head: 'feat/x' })], ['pull/12/head', 'merge-requests/7/head', 'refs/heads/feat/x']);
});

const ok = (stdout: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify(stdout), stderr: '' });
const GL: Extract<Source, { kind: 'pr' }> = { kind: 'pr', forge: 'gitlab', host: 'gitlab.com', project: 'group/web', number: 7 };
const GL_PR: PullRequestInfo = { url: 'https://gitlab.com/group/web/-/merge_requests/7', repo: 'web', base: 'main', head: 'feat/dark', headSha: 'h', baseSha: 'b', startSha: 's' };

test('review: a GitLab merge request is read with its diff refs, and its review posted line by line, then the summary', async () => {
  const sent: { endpoint: string; body: Record<string, unknown> }[] = [];
  const run: Run = async (cmd, args) => {
    const endpoint = args[args.length - 1]!;
    if (args.includes('--input')) {
      const body = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1]!, 'utf8')) as Record<string, unknown>;
      sent.push({ endpoint, body });
      // The second line comment is refused (its line moved): it goes into the summary.
      if (endpoint.endsWith('/discussions') && sent.filter((x) => x.endpoint.endsWith('/discussions')).length === 2) return { code: 1, stdout: '', stderr: '400 Bad request - line_code can not be blank' };
      return ok({ id: 77 });
    }
    if (endpoint.endsWith('/notes?sort=desc&order_by=created_at&per_page=100')) return ok([{ body: 'looks risky', author: { username: 'bob' }, created_at: '2026-11-01' }, { body: 'merged main', system: true }]);
    // You are me, and its commits carry one of your emails; with `bob`, one does not.
    if (endpoint === 'user') return ok({ username: 'me', email: 'me@acme.com', commit_email: 'me@users.noreply.acme.com' });
    if (endpoint.endsWith('/commits?per_page=100&page=1')) return ok([{ author_email: 'ME@acme.com', author_name: 'Me' }, { author_email: 'me@users.noreply.acme.com', author_name: 'Me' }, ...(byBob ? [{ author_email: 'bob@acme.com', author_name: 'Bob' }] : [])]);
    return ok({ title: 'Dark mode', description: 'Adds it', web_url: GL_PR.url, target_branch: 'main', source_branch: 'feat/dark', sha: 'h', diff_refs: { base_sha: 'b', start_sha: 's', head_sha: 'h' }, author: { username: 'me' } });
  };
  let byBob = false;
  const pr = await readPullRequest({ src: GL, run, bitbucket: null });
  assert.deepEqual({ ...pr, comments: pr.comments.length }, { title: 'Dark mode', url: GL_PR.url, body: 'Adds it', labels: [], comments: 1, base: 'main', head: 'feat/dark', headSha: 'h', baseSha: 'b', startSha: 's' });
  byBob = true;
  assert.equal((await readPullRequest({ src: GL, run, bitbucket: null })).notYours, 'it has commits by Bob', 'a commit by an email that is not yours');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-review-'));
  const post = { inline: [{ path: 'src/a.ts', line: 3, oldLine: 2, oldPath: 'src/z.ts', body: 'one' }, { path: 'src/b.ts', line: 9, body: 'two' }], summary: (missed: { path: string }[]) => `summary; missed ${missed.map((m) => m.path).join(',') || 'none'}` };
  const posted = await postReview({ src: GL, pr: GL_PR, post, run, bitbucket: null, tmp });
  assert.deepEqual(posted, { url: `${GL_PR.url}#note_77`, inline: 1 });
  assert.deepEqual(sent[0]!.body, { body: 'one', position: { position_type: 'text', base_sha: 'b', start_sha: 's', head_sha: 'h', new_path: 'src/a.ts', old_path: 'src/z.ts', new_line: 3, old_line: 2 } }, 'a line the PR did not change: both its numbers, and the path before a rename');
  assert.deepEqual(sent[1]!.body.position, { position_type: 'text', base_sha: 'b', start_sha: 's', head_sha: 'h', new_path: 'src/b.ts', old_path: 'src/b.ts', new_line: 9 }, 'an added line: its new number only');
  assert.equal(sent[2]!.endpoint, 'projects/group%2Fweb/merge_requests/7/notes');
  assert.deepEqual(sent[2]!.body, { body: 'summary; missed src/b.ts' }, 'the summary comes last, with what a line refused');
});

test('review: a Bitbucket pull request is read and reviewed over its API; without a token it says where to add one', async () => {
  const BB: Extract<Source, { kind: 'pr' }> = { kind: 'pr', forge: 'bitbucket', host: 'bitbucket.org', project: 'acme/shop', number: 3 };
  const calls: { method: string; url: string; body: unknown }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ method: String(init.method), url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/pullrequests/3')) return new Response(JSON.stringify({ title: 'Promo codes', description: 'Adds them', links: { html: { href: 'https://bitbucket.org/acme/shop/pull-requests/3' } }, source: { branch: { name: 'feat/promo' }, commit: { hash: 'abc123def456' } }, destination: { branch: { name: 'main' } } }), { status: 200 });
    if (url.endsWith('/user')) return new Response(JSON.stringify({ account_id: 'acc-me' }), { status: 200 });
    if (url.includes('/commits?pagelen')) return new Response(JSON.stringify({ values: [{ author: { raw: 'Me <me@acme.com>', user: { account_id: 'acc-me' } } }, { author: { raw: 'Eve <eve@x.io>' } }] }), { status: 200 });
    if (url.includes('/comments?pagelen')) return new Response(JSON.stringify({ values: [{ content: { raw: 'gone' }, deleted: true }, { content: { raw: 'ship it' }, user: { display_name: 'Ann' }, created_on: '2026-11-02' }] }), { status: 200 });
    const body = init.body ? (JSON.parse(String(init.body)) as { inline?: { to: number } }) : {};
    if (body.inline && body.inline.to === 9) return new Response(JSON.stringify({ error: { message: 'line not in the diff' } }), { status: 400 });
    return new Response(JSON.stringify({ id: 5, links: { html: { href: 'https://bitbucket.org/acme/shop/pull-requests/3/_/diff#comment-5' } } }), { status: 201 });
  }) as unknown as typeof globalThis.fetch;
  const client = new BitbucketClient({ email: 'dev@acme.com', token: 'tok-123456789' }, { fetch, sleep: async () => {} });
  const pr = await readPullRequest({ src: BB, run: async () => ({ code: 1, stdout: '', stderr: '' }), bitbucket: client });
  assert.deepEqual({ ...pr, comments: pr.comments.map((c) => c.body) }, { title: 'Promo codes', url: 'https://bitbucket.org/acme/shop/pull-requests/3', body: 'Adds them', labels: [], comments: ['ship it'], base: 'main', head: 'feat/promo', headSha: 'abc123def456', notYours: 'someone else opened it' });

  const post = { inline: [{ path: 'src/a.ts', line: 3, body: 'one' }, { path: 'src/b.ts', line: 9, body: 'two' }], summary: (missed: { path: string }[]) => `missed ${missed.map((m) => m.path).join(',')}` };
  const posted = await postReview({ src: BB, pr: { url: pr.url, repo: 'shop', base: 'main', head: 'feat/promo', headSha: pr.headSha }, post, run: async () => ({ code: 1, stdout: '', stderr: '' }), bitbucket: client, tmp: os.tmpdir() });
  assert.deepEqual(posted, { url: 'https://bitbucket.org/acme/shop/pull-requests/3/_/diff#comment-5', inline: 1 });
  const comments = calls.filter((c) => c.method === 'POST');
  assert.deepEqual(comments[0]!.body, { content: { raw: 'one' }, inline: { path: 'src/a.ts', to: 3 } });
  assert.deepEqual(comments[2]!.body, { content: { raw: 'missed src/b.ts' } });

  await assert.rejects(readPullRequest({ src: BB, run: async () => ({ code: 1, stdout: '', stderr: '' }), bitbucket: null }), /save one in Integrations → Bitbucket/);
});

const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const STAGES: StoredPipeline = { mode: 'review_only', scenario: 'deliver', stages: [{ agent: 'reviewer', output: 'verdict', scope: 'task', approval: false }], reviewLoop: null, warnings: [] };
const PR_SOURCE: Source = { kind: 'pr', forge: 'github', host: 'github.com', project: 'acme/api', number: 12 };

function reviewed(source: Source = PR_SOURCE): OrchEvent[] {
  const pr = source.kind === 'pr' ? { pr: { url: 'u', repo: 'api', base: 'main', head: 'f', headSha: 'h' } } : {};
  return [
    { type: 'task_created', taskId: 'api-pr-12', input: 'u', source, scenario: 'deliver', scenarioName: 'pr-review', scenarioLabel: 'PR review', auto: false, pipeline: STAGES, limits: { reviewRounds: 2, gateAttempts: 3 }, knownRepos: ['api'], at: at(0) },
    { type: 'intake_completed', spec: { id: 'api-pr-12', source, title: 't', description: '', acceptanceCriteria: [], links: [], ...pr }, repos: [{ name: 'api', mode: 'full', baseBranch: 'main' }], at: at(1) },
    { type: 'stage_started', agent: 'reviewer', at: at(2) },
    { type: 'stage_completed', agent: 'reviewer', artifact: 'reviews/r1/reviewer.md', verdict: { status: 'approved', summary: 'ok', findings: [] }, at: at(3) },
  ] as OrchEvent[];
}

test('machine: a pull request reviewed waits for you to post it; posting is recorded, skipping finishes', () => {
  const s = replay(reviewed());
  assert.equal(s.checkpoint && s.checkpoint.id, 'post-review');
  assert.deepEqual(s.checkpoint!.options, ['post', 'skip']);
  assert.equal(s.phase, 'finish');
  const early = transition(s, { type: 'review_posted', url: 'x', inline: 0, at: at(4) } as EventOf<'review_posted'>);
  assert.ok(!early.ok, 'not before you say so');

  const answered = replay([...reviewed(), { type: 'checkpoint_answered', id: 'post-review', option: 'post', at: at(4) } as OrchEvent]);
  assert.deepEqual(nextAction(answered), { kind: 'post-review' });
  const posted = replay([...reviewed(), { type: 'checkpoint_answered', id: 'post-review', option: 'post', at: at(4) }, { type: 'review_posted', url: 'https://x/pull/12#r', inline: 2, at: at(5) }] as OrchEvent[]);
  assert.equal(posted.status, 'done');
  assert.equal(posted.outcome, 'posted');
  assert.deepEqual(posted.reviewPosted, { url: 'https://x/pull/12#r', inline: 2 });

  const picked = replay([...reviewed(), { type: 'checkpoint_answered', id: 'post-review', option: 'post', omit: ['0.1', '0.3'], at: at(4) } as OrchEvent]);
  assert.deepEqual(picked.reviewOmit, ['0.1', '0.3'], 'what you left out waits for the post, also after a reload');

  const skipped = replay([...reviewed(), { type: 'checkpoint_answered', id: 'post-review', option: 'skip', at: at(4) } as OrchEvent]);
  assert.equal(skipped.outcome, 'completed');
  assert.equal(skipped.reviewOmit, undefined);
  const toFix = replay([...reviewed(), { type: 'checkpoint_answered', id: 'post-review', option: 'skip', omit: ['0.1'], at: at(4) } as OrchEvent]);
  assert.equal(toFix.status, 'done');
  assert.deepEqual(toFix.reviewOmit, ['0.1'], 'finished to be fixed: what you left out is not asked to be fixed');

  // A review-only task of another source (a log of before, or words) finishes as it always did.
  const words = replay(reviewed({ kind: 'text', text: 'review it' }));
  assert.equal(words.status, 'done');
  assert.equal(words.checkpoint, null);
});

test("machine: a scenario's pr.post none posts nothing and asks nothing; postWhen auto posts without asking", () => {
  const as = (pr: Partial<StoredPipeline>): OrchEvent[] => reviewed().map((e) => (e.type === 'task_created' ? { ...e, pipeline: { ...e.pipeline, ...pr } } : e));
  const none = replay(as({ prPost: 'none' }));
  assert.equal(none.checkpoint, null);
  assert.equal(none.outcome, 'completed');
  const auto = replay(as({ prPostWhen: 'auto' }));
  assert.equal(auto.checkpoint, null);
  assert.deepEqual(nextAction(auto), { kind: 'post-review' });
});

test('pipeline: a pull request review ends with your decision and the review posted to it', () => {
  assert.deepEqual(outline(STAGES, { pr: true }).map((o) => o.text), ['reviewer', 'you decide', 'review posted to the PR']);
  assert.deepEqual(outline(STAGES).map((o) => o.text), ['reviewer']);
});

test('review: a try again after the summary failed does not post the line comments twice', async () => {
  const lines: string[] = [];
  let summaryFails = true;
  const run: Run = async (cmd, args) => {
    const endpoint = args[args.length - 1]!;
    const body = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1]!, 'utf8')) as { body: string };
    if (endpoint.endsWith('/discussions')) {
      lines.push(body.body);
      return ok({ id: 1 });
    }
    if (summaryFails) return { code: 1, stdout: '', stderr: '502 Bad Gateway' };
    return ok({ id: 77 });
  };
  const post = { inline: [{ path: 'src/a.ts', line: 3, body: 'one' }, { path: 'src/b.ts', line: 9, body: 'two' }], summary: () => 'summary' };
  const done = new Set<string>();
  const already: PostedComments = { done, record: async (key) => void done.add(key) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-review-'));
  await assert.rejects(() => postReview({ src: GL, pr: GL_PR, post, run, bitbucket: null, tmp, already }), /502/);
  assert.deepEqual(lines, ['one', 'two']);
  assert.equal(done.size, 2, 'each comment was written down as it landed');

  summaryFails = false;
  const posted = await postReview({ src: GL, pr: GL_PR, post, run, bitbucket: null, tmp, already });
  assert.deepEqual(lines, ['one', 'two'], 'the second try posted no line again');
  assert.deepEqual(posted, { url: `${GL_PR.url}#note_77`, inline: 2 }, 'and still counts the ones that are there');
});

test('review: on GitHub a review whose line comments went one by one and whose summary failed is not repeated whole', async () => {
  const GH: Extract<Source, { kind: 'pr' }> = { kind: 'pr', forge: 'github', host: 'github.com', project: 'acme/api', number: 12 };
  const sent: string[] = [];
  let reviewFails = 0;
  const run: Run = async (cmd, args) => {
    const endpoint = args[args.length - 1]!;
    const body = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1]!, 'utf8')) as { comments?: unknown[]; body: string };
    sent.push(`${endpoint.split('/').pop()}:${body.comments ? body.comments.length : body.body}`);
    if (endpoint.endsWith('/comments')) return ok({ id: 1 });
    // The first review is refused for a line (422), the next (with the summary alone) for a bad gateway, the third goes through.
    if (body.comments && body.comments.length) return { code: 1, stdout: '', stderr: 'HTTP 422 Unprocessable Entity' };
    return reviewFails++ === 0 ? { code: 1, stdout: '', stderr: 'HTTP 502' } : ok({ html_url: 'https://github.com/acme/api/pull/12#pullrequestreview-1' });
  };
  const post = { inline: [{ path: 'a.ts', line: 1, body: 'one' }, { path: 'b.ts', line: 2, body: 'two' }], summary: () => 'summary' };
  const done = new Set<string>();
  const already: PostedComments = { done, record: async (key) => void done.add(key) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-review-'));
  await assert.rejects(() => postReview({ src: GH, pr: GL_PR, post, run, bitbucket: null, tmp, already }), /502/);
  assert.deepEqual(sent, ['reviews:2', 'comments:one', 'comments:two', 'reviews:0'], 'a review of both, then each alone, then the summary');
  sent.length = 0;
  const posted = await postReview({ src: GH, pr: GL_PR, post, run, bitbucket: null, tmp, already });
  assert.deepEqual(sent, ['reviews:0'], 'the retry posts the summary only, no line comment');
  assert.equal(posted.inline, 2);
});

test('review: a removed SQL comment and an added line that starts with ++ are lines of the hunk, not file headers', () => {
  const diff = [
    'diff --git a/db/schema.sql b/db/schema.sql',
    '--- a/db/schema.sql',
    '+++ b/db/schema.sql',
    '@@ -1,4 +1,4 @@',
    ' CREATE TABLE bets (',
    '--- the old comment',
    '+++x counter',
    '   id INT',
    ' );',
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -3 +3 @@',
    '-old',
    '+new',
  ].join('\n');
  const files = changedLines(diff);
  assert.deepEqual([...files.keys()], ['db/schema.sql', 'README.md'], 'no file named after a line of the hunk');
  assert.deepEqual([...files.get('db/schema.sql')!.lines], [[1, 1], [2, null], [3, 3], [4, 4]]);
  assert.deepEqual([...files.get('README.md')!.lines], [[3, null]]);
});

test('review: as one comment, the findings still open once per line, the rounds, and the fixes pushed', () => {
  const diff = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n x\n+y\n';
  const verdicts: RecordedVerdict[] = [
    { agent: 'reviewer', artifact: 'reviews/r2/reviewer.md', status: 'changes_requested', findings: [{ severity: 'minor', repo: 'web', file: 'src/a.ts', line: 2, problem: 'a name' }, { severity: 'major', repo: 'web', problem: 'no test' }] },
    { agent: 'appsec', artifact: 'reviews/r2/appsec.md', status: 'approved', findings: [{ severity: 'minor', repo: 'web', file: 'src/a.ts', line: 2, problem: 'the same line' }] },
  ];
  const post = summaryPost({ verdicts, summaries: [{ agent: 'reviewer', status: 'changes_requested', summary: 'one\nthing' }], diff, repo: 'web', rounds: [{ round: 1, blocker: 1, major: 1, minor: 0 }, { round: 2, blocker: 0, major: 1, minor: 1 }], pushed: { branch: 'feat/dark', commit: 'abcdef123456' } });
  assert.equal(post.single, true);
  assert.deepEqual(post.inline, [], 'no comment on a line');
  const text = post.summary([]);
  assert.ok(text.startsWith(`${REVIEW_MARKER}\n\n## Review\n\n**0 blocker · 1 major · 1 minor** open, after 2 rounds`), text);
  assert.match(text, /Fixes pushed to `feat\/dark`, now at `abcdef1`\./);
  assert.match(text, /> \*\*reviewer\*\* \(changes requested\): one thing/);
  assert.match(text, /### Rounds\n\n\| Round \| Blocker \| Major \| Minor \|\n\|---\|---\|---\|---\|\n\| 1 \| 1 \| 1 \| 0 \|\n\| 2 \| 0 \| 1 \| 1 \|/);
  assert.equal((text.match(/src\/a\.ts:2/g) ?? []).length, 1, 'two reviewers on one line: listed once');
  assert.doesNotMatch(postPreview(post, 'u'), /claudestrator:review/, 'the preview leaves the marker out');
  assert.doesNotMatch(summaryPost({ verdicts: [], summaries: [], diff, repo: 'web', rounds: [{ round: 1, blocker: 0, major: 0, minor: 0 }] }).summary([]), /Rounds|Fixes pushed/, 'one round, nothing pushed: neither');
});

test("review: what is published never carries a credential of the repo's files or one shaped like a credential", () => {
  const values = secretValues(['DB_PASSWORD=hunter2hunter2\nexport API_TOKEN="tok-abcdef"\nPORT=5432\nSHORT_SECRET=abc\n# PASSWORD=commented', 'auth.key: s3cr3t-value']);
  assert.deepEqual(values, ['hunter2hunter2', 's3cr3t-value', 'tok-abcdef']);
  const gh = `ghp_${'a'.repeat(36)}`;
  assert.equal(
    redact(`the pass is hunter2hunter2, token ${gh}, db postgres://app:s3cret@db.prod.acme.io/x, local postgres://app:pw@localhost/x, port 5432`, values),
    'the pass is `[redacted]`, token `[redacted]`, db postgres://app:`[redacted]`@db.prod.acme.io/x, local postgres://app:pw@localhost/x, port 5432'
  );
});

test('review: a GitLab merge request with more commits than are read is not called yours; the newest notes are read', async () => {
  const pages: string[] = [];
  const commit = (n: number) => ({ author_email: n === 1 ? 'eve@x.io' : 'me@acme.com', author_name: n === 1 ? 'Eve' : 'Me' });
  const run: Run = async (_cmd, args) => {
    const endpoint = args[args.length - 1]!;
    if (endpoint === 'user') return ok({ username: 'me', email: 'me@acme.com' });
    if (endpoint.includes('/commits?')) {
      pages.push(endpoint);
      const page = Number(/page=(\d+)$/.exec(endpoint)![1]);
      // Eve's commit is on the first page; 1 000 of yours follow, more than are read.
      return ok(Array.from({ length: 100 }, (_, i) => commit(page === 1 && i === 0 ? 1 : 2)));
    }
    if (endpoint.includes('/notes?')) return ok([{ body: 'newest', author: { username: 'bob' } }, { body: 'older', author: { username: 'ann' } }]);
    return ok({ title: 'x', author: { username: 'me' }, diff_refs: {} });
  };
  const pr = await readPullRequest({ src: GL, run, bitbucket: null });
  assert.equal(pages.length, 10, 'ten pages, then it stops');
  assert.match(pr.notYours ?? '', /Eve.*not all read/);
  assert.deepEqual(pr.comments.map((c) => c.body), ['older', 'newest'], 'the newest, in the order they were written');
});

test('review: a Bitbucket pull request whose commits run past the pages read is not called yours', async () => {
  const BB: Extract<Source, { kind: 'pr' }> = { kind: 'pr', forge: 'bitbucket', host: 'bitbucket.org', project: 'acme/shop', number: 3 };
  const fetch = (async (url: string) => {
    if (url.endsWith('/pullrequests/3')) return new Response(JSON.stringify({ title: 't', author: { account_id: 'acc-me' }, source: {}, destination: {} }), { status: 200 });
    if (url.endsWith('/user')) return new Response(JSON.stringify({ account_id: 'acc-me' }), { status: 200 });
    if (url.includes('/commits')) return new Response(JSON.stringify({ values: [{ author: { user: { account_id: 'acc-me' } } }], next: 'https://api.bitbucket.org/2.0/repositories/acme/shop/pullrequests/3/commits?page=x' }), { status: 200 });
    return new Response(JSON.stringify({ values: [] }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const client = new BitbucketClient({ email: 'dev@acme.com', token: 'tok-123456789' }, { fetch, sleep: async () => {} });
  const pr = await readPullRequest({ src: BB, run: async () => ({ code: 1, stdout: '', stderr: '' }), bitbucket: client });
  assert.match(pr.notYours ?? '', /not all of them could be read/);
});

test('review: as one comment it takes the place of your last on GitLab and Bitbucket, and is added when there is none', async () => {
  const sent: (readonly string[])[] = [];
  const run: Run = async (_cmd, args) => {
    sent.push(args);
    const endpoint = args[args.length - 1]!;
    if (endpoint === 'user') return ok({ username: 'me' });
    if (endpoint.includes('/notes?')) return ok([{ id: 3, body: `${REVIEW_MARKER}\nold`, author: { username: 'me' } }, { id: 4, body: `${REVIEW_MARKER}\nhis`, author: { username: 'bob' } }, { id: 5, body: 'thanks', author: { username: 'me' } }]);
    return ok({ id: 3 });
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-review-'));
  const posted = await postSummary({ src: GL, pr: GL_PR, body: `${REVIEW_MARKER}\nnew`, marker: REVIEW_MARKER, run, bitbucket: null, tmp });
  assert.deepEqual(posted, { url: `${GL_PR.url}#note_3`, inline: 0 });
  const put = sent.find((a) => a.includes('PUT'))!;
  assert.equal(put[put.length - 1], 'projects/group%2Fweb/merge_requests/7/notes/3', 'your own, not the one that only looks like it');

  const calls: { method: string; url: string; body: unknown }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ method: String(init.method), url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/user')) return new Response(JSON.stringify({ account_id: 'acc-me' }), { status: 200 });
    if (url.includes('/comments?pagelen')) return new Response(JSON.stringify({ values: [{ id: 9, content: { raw: `${REVIEW_MARKER}\nold` }, user: { account_id: 'acc-eve' } }, { id: 10, content: { raw: `${REVIEW_MARKER}\nold` }, user: { account_id: 'acc-me' }, inline: { path: 'a', to: 1 } }] }), { status: 200 });
    return new Response(JSON.stringify({ id: 11, links: { html: { href: 'https://bitbucket.org/acme/shop/pull-requests/3/_/diff#comment-11' } } }), { status: 201 });
  }) as unknown as typeof globalThis.fetch;
  const client = new BitbucketClient({ email: 'dev@acme.com', token: 'tok-123456789' }, { fetch, sleep: async () => {} });
  const BB: Extract<Source, { kind: 'pr' }> = { kind: 'pr', forge: 'bitbucket', host: 'bitbucket.org', project: 'acme/shop', number: 3 };
  const bb = await postSummary({ src: BB, pr: { url: 'https://bitbucket.org/acme/shop/pull-requests/3', repo: 'shop', base: 'main', head: 'f', headSha: 'h' }, body: `${REVIEW_MARKER}\nnew`, marker: REVIEW_MARKER, run, bitbucket: client, tmp });
  assert.equal(bb.url, 'https://bitbucket.org/acme/shop/pull-requests/3/_/diff#comment-11');
  const write = calls.find((c) => c.method !== 'GET')!;
  assert.deepEqual([write.method, write.url.replace(/^.*\/repositories/, '')], ['POST', '/acme/shop/pullrequests/3/comments'], "someone else's and a line comment are not yours to replace: a new one");
});
