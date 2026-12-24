// PR review end to end: a pull request's link, its head in a worktree of its own, the reviewers (two at once once the
// appsec reviewer is on), and the review posted to it only once you say so. Real git and engine, the fake Claude CLI,
// gh answered by a fake, and an origin that looks like GitHub but is a bare repo here with the PR's ref in it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { reviewFindings } from '../src/fix';
import * as view from '../src/view';
import { workspaceLayout } from '../src/state';
import { git, harness, previewOf, runTask, waitFor } from './helpers/e2e';
import { fakeGh, prWorkspace } from './helpers/pr';

const FINDINGS = JSON.stringify([
  { severity: 'major', repo: 'api', file: 'src/cap.js', line: 2, problem: 'bet() never checks CAP', fix: 'refuse x > CAP' },
  { severity: 'minor', repo: 'api', file: 'api/README.md', line: 99, problem: 'the cap is not documented' },
]);
const PR = 'https://github.com/acme/api/pull/12';

test('PR review: a pull request link is reviewed in a worktree at its head, and posted with comments on its lines once you say so', async () => {
  const { ws, api, sha } = prWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS });
  const posted: Record<string, unknown>[] = [];
  h.engine.cli = fakeGh(sha, posted);
  try {
    const p = await previewOf(h.engine, { text: PR });
    assert.equal(p.scenarioName, 'pr-review', 'the link picks the PR review');
    assert.equal(p.taskId, 'api-pr-12');
    assert.deepEqual(p.source, { kind: 'pr', forge: 'github', host: 'github.com', project: 'acme/api', number: 12 });
    assert.deepEqual(p.pipeline.stages.map((st) => st.agent), ['reviewer'], 'the appsec reviewer is off by default');
    assert.equal(p.problem, undefined);

    const { taskId } = await h.engine.start({ text: PR });
    assert.equal((await view.detail(h.engine, taskId)).source!.url, PR, "linked to its pull request before reading it: a delivery's Review PRs finds it at once");
    let s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'post-review', JSON.stringify(h.engine.lastError(taskId)));
    assert.equal(s.spec!.title, 'Cap bets at 100');
    assert.deepEqual(s.spec!.acceptanceCriteria, ['a bet over 100 is refused']);
    assert.deepEqual(s.spec!.pr, { url: PR, repo: 'api', base: 'main', head: 'feat/cap', headSha: sha });
    assert.deepEqual(s.repos, [{ name: 'api', mode: 'full', baseBranch: 'main' }]);

    // Read at the PR's head, in a worktree; your checkout stays on main, as it was.
    const dir = workspaceLayout(ws).worktree(taskId, 'api');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), sha);
    assert.equal(git(api, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(api, 'status', '--porcelain'), '');
    const diff = await h.engine.svc.readArtifact(taskId, 'reviews/r1/diff.patch');
    assert.match(diff, /^################ api \(acme\/api#12: feat\/cap → main, at [0-9a-f]{12}\)\n/);
    assert.match(diff, /\+\+\+ b\/src\/cap\.js/);
    const prompt = fs.readFileSync(path.join(h.state, 'prompt-reviewer.txt'), 'utf8');
    assert.ok(prompt.includes(`The pull request under review: ${PR}, from feat/cap into main, in the repo api. Its code at the commit under review is checked out at ${dir}.`), prompt);
    assert.ok(JSON.stringify(h.calls()).includes('This is a pull request someone opened, not a task'), "the scenario's step instructions reach the reviewer");
    // Its own settings (hooks, env, an MCP file) are someone else's code: the reviewer loads the user's settings only.
    const sources = h.calls().filter((c: { args: string[] }) => c.args.includes('--setting-sources')).map((c: { args: string[] }) => c.args[c.args.indexOf('--setting-sources') + 1]);
    assert.ok(sources.length > 0 && sources.every((x: string | undefined) => x === 'user'), `setting sources: ${sources.join('|')}`);

    // What would be posted is in front of you before it is.
    const d = await view.detail(h.engine, taskId);
    assert.equal(d.status.label, 'Post the review');
    const ctx = await h.engine.checkpointContext(s, s.checkpoint);
    assert.match(ctx.text, /### On the changed lines\n\n\*\*`src\/cap\.js:2`\*\*\n\n\*\*Major:\*\* bet\(\) never checks CAP\n\n\*\*Fix:\*\* refuse x > CAP/);
    assert.match(ctx.text, /### Findings\n\n- \*\*Minor\*\* `README\.md:99` the cap is not documented/, 'off the diff: in the summary, without the repo before its path');
    assert.match((await h.engine.fileDiff(taskId, { repo: 'api', file: 'src/cap.js' })).patch, /^diff --git a\/src\/cap\.js b\/src\/cap\.js\n[\s\S]*^\+/m, 'a file of it, as the reviewer read it');
    assert.deepEqual(await h.engine.fileDiff(taskId, { repo: 'api', file: 'README.md' }), { patch: '', cut: false }, 'only a file of the change');
    assert.equal(posted.length, 0, 'nothing posted before you say so');
    assert.deepEqual(ctx.review!.items.map((i) => [i.severity, i.path, i.line, i.inline]), [['major', 'src/cap.js', 2, true], ['minor', 'README.md', 99, false]], 'each finding, where it would go, to untick');
    assert.deepEqual([ctx.review!.repo, ctx.review!.head], ['api', 'feat/cap'], 'where a task that fixes them starts');
    assert.equal(await h.engine.checkpointContext(s, s.checkpoint), ctx, 'the diff is read and placed once per question, not on every refresh');

    // The minor one unticked: it goes nowhere.
    const minor = ctx.review!.items.find((i) => i.severity === 'minor')!.id;
    await h.engine.answer({ taskId, checkpointId: 'post-review', option: 'post', args: { omit: [minor], confirmed: true } });
    s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)));
    assert.equal(s.outcome, 'posted', JSON.stringify(h.engine.lastError(taskId)));
    assert.deepEqual(s.reviewPosted, { url: 'https://github.com/acme/api/pull/12#pullrequestreview-1', inline: 1 });
    const review = posted[0]!;
    assert.equal(review.commit_id, sha, 'on the commit that was reviewed');
    assert.equal(review.event, 'COMMENT', 'neither an approval nor a request for changes: yours to give');
    assert.deepEqual(review.comments, [{ path: 'src/cap.js', line: 2, side: 'RIGHT', body: '**Major:** bet() never checks CAP\n\n**Fix:** refuse x > CAP' }]);
    assert.equal(String(review.body), '## Review\n\n**reviewer** (changes requested): reviewer read it\n\n1 comment on the changed lines.\n', 'the one you unticked is not in it');
    assert.deepEqual(s.reviewOmit, [minor]);
    assert.equal((await view.detail(h.engine, taskId)).status.label, 'Review posted');
    assert.ok(!fs.existsSync(dir), "the worktree is gone once it is done");
    assert.equal(git(api, 'worktree', 'list').split('\n').length, 1);
  } finally {
    h.hooks.dispose();
  }
});

test('PR review: a worktree with a change in it is not removed when the review ends, and the log says why', async () => {
  const { ws, sha } = prWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS });
  h.engine.cli = fakeGh(sha, []);
  try {
    const { taskId } = await h.engine.start({ text: PR });
    await runTask(h.engine, taskId);
    const dir = workspaceLayout(ws).worktree(taskId, 'api');
    fs.writeFileSync(path.join(dir, 'fix.txt'), 'begun\n');
    await h.engine.answer({ taskId, checkpointId: 'post-review', option: 'post', args: { confirmed: true } });
    const s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)));
    assert.equal(s.outcome, 'posted', JSON.stringify(h.engine.lastError(taskId)));
    assert.equal(fs.readFileSync(path.join(dir, 'fix.txt'), 'utf8'), 'begun\n');
    const notes = (await h.engine.svc.events(taskId)).flatMap((e) => (e.type === 'note' ? [e.message] : []));
    assert.ok(notes.some((m) => m.startsWith("The review's worktree stays, as it has uncommitted changes (fix.txt)") && m.includes(dir)), JSON.stringify(notes));

    // Commits on no branch are work too: removing the worktree without a yes would lose them.
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'fix');
    const kept = await h.engine.cleanup(taskId);
    assert.deepEqual(kept.map((r) => r.status), ['kept']);
    assert.match(kept[0]!.error!, /commits that are on no branch/);
    assert.deepEqual(await h.engine.cleanup(taskId, true), [{ repo: 'api', status: 'removed' }], 'Remove Anyway removes it');
  } finally {
    h.hooks.dispose();
  }
});

test('PR review: with the appsec reviewer on, the two review at once; finishing without posting posts nothing; a second run is a new task', async () => {
  const { ws, sha } = prWorkspace('repos:\n  api: {}\nagents:\n  appsec-reviewer: { enabled: true }\ngroups:\n  crash: { type: epic, label: Crash }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS });
  const posted: Record<string, unknown>[] = [];
  h.engine.cli = fakeGh(sha, posted);
  try {
    const { taskId } = await h.engine.start({ text: PR });
    let s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'post-review', JSON.stringify(h.engine.lastError(taskId)));
    const stages = s.pipeline.stages;
    assert.deepEqual(stages.map((st) => st.agent), ['reviewer', 'appsec-reviewer']);
    assert.ok(stages[0]!.group !== undefined && stages[0]!.group === stages[1]!.group, 'one Parallel');
    assert.deepEqual(s.review.verdicts.map((v) => v.agent).sort(), ['appsec-reviewer', 'reviewer']);
    assert.match((await h.engine.checkpointContext(s, s.checkpoint)).text, /\*\*appsec-reviewer\*\* \(no blocking findings\): appsec-reviewer read it/);

    await h.engine.answer({ taskId, checkpointId: 'post-review', option: 'skip' });
    s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)));
    assert.equal(s.outcome, 'completed');
    assert.equal(posted.length, 0);
    assert.equal((await view.detail(h.engine, taskId)).status.label, 'Reviewed');

    // Fix in terminal: the review's worktree went with it; one is made again at the pull request's tip, and kept.
    const tree = workspaceLayout(ws).worktree(taskId, 'api');
    await h.engine.cleanup(taskId, true); // as a run that ends at done does
    assert.equal(fs.existsSync(tree), false, "the review's worktree is gone once it is done");
    assert.equal(await h.engine.prFixWorktree(taskId), tree);
    assert.equal(git(tree, 'rev-parse', 'HEAD'), sha, "at the pull request's tip");
    fs.writeFileSync(path.join(tree, 'fix.txt'), 'begun\n');
    assert.equal(await h.engine.prFixWorktree(taskId), tree);
    assert.equal(fs.readFileSync(path.join(tree, 'fix.txt'), 'utf8'), 'begun\n', 'a fix begun there stays as it is');
    assert.deepEqual((await h.engine.cleanup(taskId)).map((x) => [x.repo, x.status]), [['api', 'kept']], 'Remove worktrees keeps one with work in it');
    fs.rmSync(path.join(tree, 'fix.txt'));
    assert.deepEqual(await h.engine.cleanup(taskId), [{ repo: 'api', status: 'removed' }]);
    await assert.rejects(h.engine.prFixWorktree('T-none'), /no task|not found|T-none/);

    const again = await h.engine.start({ text: PR });
    assert.equal(again.taskId, 'api-pr-12-2', 'the pull request may have moved: a new review');
    assert.equal(again.created, true);

    // As the task screen's Review again and a delivery's Review N PRs start it: the scenario named, in a group. One
    // not finished yet is continued, not started twice.
    const named = await h.engine.start({ text: PR, scenario: 'pr-review', group: 'crash' });
    assert.deepEqual(named, { taskId: 'api-pr-12-2', created: false }, 'the review not finished is the one continued');
    await runTask(h.engine, again.taskId);
    await h.engine.answer({ taskId: again.taskId, checkpointId: 'post-review', option: 'skip' });
    await waitFor(async () => (h.engine.isRunning(again.taskId) ? null : true));
    const third = await h.engine.start({ text: PR, scenario: 'pr-review', group: 'crash' });
    assert.equal(third.taskId, 'api-pr-12-3');
    const s3 = await h.engine.svc.state(third.taskId);
    assert.equal(s3.scenarioName, 'pr-review');
    assert.equal(s3.group && s3.group.label, 'Crash', "in the delivery's group");
  } finally {
    h.hooks.dispose();
  }
});

test('PR review: finished to be fixed, it posts nothing, keeps out what you unticked, and has its worktree ready at once; its task leaves Active then', async () => {
  const { ws, sha } = prWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS });
  const posted: Record<string, unknown>[] = [];
  h.engine.cli = fakeGh(sha, posted);
  const sections = async (taskId: string) => view.sectionsOf([await view.summary(h.engine, { taskId, state: await h.engine.svc.state(taskId) })]).map((s) => s.key);
  try {
    const { taskId } = await h.engine.start({ text: PR });
    const asks = await runTask(h.engine, taskId);
    assert.deepEqual(await sections(taskId), ['active'], 'it waits for you');
    const ctx = await h.engine.checkpointContext(asks, asks.checkpoint);
    const minor = ctx.review!.items.find((i) => i.severity === 'minor')!.id;

    await assert.rejects(h.engine.answer({ taskId, checkpointId: 'post-review', option: 'skip', args: { at: 'another question', omit: [minor] } }), (e: { code?: string }) => e.code === 'stale_checkpoint');
    assert.equal((await h.engine.svc.state(taskId)).status, 'waiting', 'a stale click finishes nothing');

    await h.engine.answer({ taskId, checkpointId: 'post-review', option: 'skip', args: { at: asks.checkpoint!.at, omit: [minor] } });
    // Asked for right away, as the button does: nothing may take the worktree away after.
    const dir = await h.engine.prFixWorktree(taskId);
    await h.engine.settled(taskId);
    const s = await h.engine.svc.state(taskId);
    assert.deepEqual([s.status, s.outcome, posted.length], ['done', 'completed', 0]);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), sha);
    assert.deepEqual(reviewFindings(s.review.verdicts, s.reviewOmit).map((f) => f.severity), ['major']);
    assert.deepEqual(await sections(taskId), ['ungrouped']);
  } finally {
    h.hooks.dispose();
  }
});

test('PR review: a line GitHub refuses keeps its comment out of the review, and the other lines still get theirs', async () => {
  const { ws, sha } = prWorkspace();
  const two = JSON.stringify([
    { severity: 'major', repo: 'api', file: 'src/cap.js', line: 2, problem: 'bet() never checks CAP' },
    { severity: 'minor', repo: 'api', file: 'src/cap.js', line: 1, problem: 'name the cap' },
  ]);
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: two });
  const posted: Record<string, unknown>[] = [];
  const single: Record<string, unknown>[] = [];
  h.engine.cli = fakeGh(sha, posted, { refuseLine: 1, single });
  try {
    const { taskId } = await h.engine.start({ text: PR });
    await runTask(h.engine, taskId);
    await h.engine.answer({ taskId, checkpointId: 'post-review', option: 'post', args: { confirmed: true } });
    const s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)));
    assert.equal(s.outcome, 'posted', JSON.stringify(h.engine.lastError(taskId)));
    assert.equal((posted[0]!.comments as unknown[]).length, 2, 'first as one review, which GitHub refused');
    assert.deepEqual(single.map((c) => [c.path, c.line, c.side, c.commit_id]), [['src/cap.js', 2, 'RIGHT', sha], ['src/cap.js', 1, 'RIGHT', sha]], 'then each line on its own');
    assert.deepEqual(posted[1]!.comments, [], 'the review carries the summary');
    const body = String(posted[1]!.body);
    assert.match(body, /1 comment on the changed lines\./);
    assert.match(body, /### On lines that could not take a comment\n\n- `src\/cap\.js:1` \*\*Minor:\*\* name the cap/);
    assert.doesNotMatch(body, /never checks CAP/, 'the line that took its comment is not repeated');
    assert.deepEqual(s.reviewPosted, { url: 'https://github.com/acme/api/pull/12#pullrequestreview-1', inline: 1 });
  } finally {
    h.hooks.dispose();
  }
});

test('PR review: a pull request is not delivered, PR review takes nothing else, and its repo must be one of the workspace', async () => {
  const { ws, sha } = prWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  h.engine.cli = fakeGh(sha, []);
  try {
    const deliver = await previewOf(h.engine, { text: PR, scenario: 'deliver' });
    assert.match(deliver.problem!, /acme\/api#12 is a pull request to review: choose PR review/);
    await assert.rejects(h.engine.start({ text: PR, scenario: 'deliver' }), (e: { code?: string }) => e.code === 'pr_review');

    const words = await previewOf(h.engine, { text: 'Add a cap on bets', scenario: 'pr-review' });
    assert.match(words.problem!, /PR review takes a pull request/);

    const ref = await previewOf(h.engine, { text: '#12', scenario: 'pr-review' });
    assert.deepEqual(ref.source, { kind: 'pr', forge: 'github', host: 'github.com', project: 'acme/api', number: 12 }, '#12 of the one repo, as a pull request');
    assert.equal(ref.problem, undefined);

    const elsewhere = await previewOf(h.engine, { text: 'https://github.com/other/lib/pull/3' });
    assert.match(elsewhere.problem!, /no repo of this workspace has other\/lib on github\.com as its origin/);

    const mr = await previewOf(h.engine, { text: 'https://gitlab.com/acme/web/-/merge_requests/7/diffs' });
    assert.equal(mr.taskId, 'web-mr-7');
    assert.equal(mr.scenarioName, 'pr-review');
  } finally {
    h.hooks.dispose();
  }
});

test("PR review: a trigger's start (once) leaves be a review still going and a commit already reviewed; a new commit gets one", async () => {
  const { ws, api, sha } = prWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS });
  h.engine.cli = fakeGh(sha, []);
  try {
    const first = await h.engine.start({ text: PR, once: true });
    assert.equal(first.created, true);
    assert.equal((await runTask(h.engine, first.taskId)).checkpoint!.id, 'post-review');
    assert.deepEqual(await h.engine.start({ text: PR, once: true }), { taskId: first.taskId, created: false, skipped: 'running' }, 'it waits for you: still going');

    await h.engine.answer({ taskId: first.taskId, checkpointId: 'post-review', option: 'skip' });
    await waitFor(async () => ((await h.engine.svc.state(first.taskId)).status === 'done' ? true : null));
    assert.deepEqual(await h.engine.start({ text: PR, once: true }), { taskId: first.taskId, created: false, skipped: 'reviewed' }, 'its commit was reviewed');

    // Someone pushes to the pull request: the trigger reviews it again. A start of yours (no once) always does.
    git(api, 'switch', '-q', '-c', 'next', sha);
    fs.writeFileSync(path.join(api, 'NOTES.md'), 'more\n');
    git(api, 'add', '.');
    git(api, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'more');
    git(api, 'push', '-q', '-f', 'origin', 'HEAD:refs/pull/12/head');
    git(api, 'switch', '-q', 'main');
    const again = await h.engine.start({ text: PR, once: true });
    assert.equal(again.created, true);
    assert.notEqual(again.taskId, first.taskId);
    await runTask(h.engine, again.taskId);
  } finally {
    h.hooks.dispose();
  }
});
