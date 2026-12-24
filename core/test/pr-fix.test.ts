// A pull request's review that fixes what it finds, end to end: its first round only reviews, a fix round changes its
// code on a branch of the task's own, the next round reviews that, and the fixes go to the pull request's branch once
// you say so, as a fast-forward only. Real git and engine, the fake Claude CLI, gh answered by a fake.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { engineOps } from '../src/bridge';
import * as view from '../src/view';
import { workspaceLayout } from '../src/state';
import { git, harness, previewOf, runTask, waitFor } from './helpers/e2e';
import { fakeGh, prWorkspace } from './helpers/pr';

const PR = 'https://github.com/acme/api/pull/12';
const FINDINGS = JSON.stringify([{ severity: 'major', repo: 'api', file: 'src/cap.js', line: 2, problem: 'bet() never checks CAP', fix: 'refuse x > CAP' }]);
/** A scenario whose Loop has the developer fix what the reviewer finds. */
const CONFIG = 'repos:\n  api: {}\nscenarios:\n  pr-fix:\n    label: PR fix\n    agents:\n      - loop:\n          rounds: 3\n          steps: [developer, reviewer]\n';

/** The pull request's workspace, its branch feat/cap on origin too (where a push of its fixes goes). */
function fixWorkspace() {
  const w = prWorkspace(CONFIG);
  git(w.api, 'push', '-q', 'origin', `${w.sha}:refs/heads/feat/cap`);
  return { ...w, bare: path.join(w.ws, 'api-remote.git') };
}

test('PR fix: the first round reviews, a fix round fixes on its own branch, the next reviews that, and the push goes to the PR', async () => {
  const { ws, api, sha, bare } = fixWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2' });
  const comments: { id: number; login: string; body: string }[] = [];
  h.engine.cli = fakeGh(sha, [], { comments });
  try {
    const p = await previewOf(h.engine, { text: PR, scenario: 'pr-fix' });
    assert.equal(p.problem, undefined, 'a scenario of reviewers that fixes in its Loop takes a pull request');
    assert.doesNotMatch(p.warnings.join(), /no plan stage/, 'it needs none: the fixes are on the pull request');

    const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
    let s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
    assert.equal(s.plan, undefined, 'no plan: the pull request says what is reviewed');
    const ran = (await h.engine.svc.events(taskId)).flatMap((e) => (e.type === 'stage_started' ? [e.agent] : []));
    assert.deepEqual(ran, ['reviewer', 'developer', 'reviewer'], 'no fix before the first review: the code is there');
    assert.equal(s.review.round, 2);

    // Fixed in the review's worktree, on the task's branch from the commit read; your checkout stays on main.
    const dir = workspaceLayout(ws).worktree(taskId, 'api');
    const branch = `claudestrator/${taskId}`;
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
    assert.equal(git(dir, 'rev-parse', 'HEAD~1'), sha, 'one commit on top of the one the review read');
    assert.equal(git(dir, 'show', '--format=', '--name-only', 'HEAD'), 'feature.txt');
    assert.equal(git(api, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    // Round 2 read the pull request with the fixes in it, before they were committed.
    const r2 = await h.engine.svc.readArtifact(taskId, 'reviews/r2/diff.patch');
    assert.match(r2, /with this task's fixes\)\n/);
    assert.match(r2, /\+\+\+ b\/feature\.txt/);
    assert.match(r2, /\+\+\+ b\/src\/cap\.js/, 'the whole pull request, not the fix alone');
    const ctx = await h.engine.checkpointContext(s, s.checkpoint);
    assert.match(ctx.text, new RegExp(`api \\(${branch.replace('/', '\\/')} → ${sha}\\)\\n[0-9a-f]+ `), 'what goes out: the commits on top of the one read');
    assert.equal(ctx.repos![0]!.files, 1);
    assert.deepEqual(s.checkpoint!.options, ['push', 'change', 'local']);
    assert.equal((await view.detail(h.engine, taskId)).steps.find((x) => x.kind === 'finish' && x.id === 'publish')!.label, 'Push to the pull request');

    await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'push', args: { confirmed: true } });
    s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)));
    assert.equal(s.checkpoint && s.checkpoint.id, 'post-review', JSON.stringify(h.engine.lastError(taskId)));
    const head = git(bare, 'rev-parse', 'refs/heads/feat/cap');
    assert.equal(head, git(api, 'rev-parse', branch), "the pull request's branch has the fixes");
    assert.equal(git(bare, 'rev-parse', 'refs/heads/feat/cap~1'), sha, 'a fast-forward from the commit the review read');
    assert.throws(() => git(bare, 'rev-parse', '--verify', `refs/heads/${branch}`), 'no branch of the task on origin');

    // Its review goes as one comment: the lines a comment would name moved with the fixes.
    const post = await h.engine.checkpointContext(s, s.checkpoint);
    assert.equal(post.review!.single, true);
    assert.match(post.text, new RegExp(`Fixes pushed to \`feat/cap\`, now at \`${head.slice(0, 7)}\``));
    assert.match(post.text, /\| 1 \| 0 \| 1 \| 0 \|\n\| 2 \| 0 \| 0 \| 0 \|/, 'a round with the major finding, then one without');
    await h.engine.answer({ taskId, checkpointId: 'post-review', option: 'post', args: { confirmed: true } });
    s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)));
    assert.equal(s.outcome, 'posted', JSON.stringify(h.engine.lastError(taskId)));
    assert.equal(comments.length, 1);
    assert.match(comments[0]!.body, /^<!-- claudestrator:review -->\n\n## Review\n\n\*\*0 blocker · 0 major · 0 minor\*\* open, after 2 rounds/);
    assert.equal((await view.detail(h.engine, taskId)).status.label, 'Fixes pushed, review posted');
    const [line] = await engineOps(() => h.engine).tasks();
    assert.deepEqual([line!.reviews, line!.rounds], [PR, 3], 'the list names the pull request it reviewed');
    assert.deepEqual(line!.steps!.flatMap((x) => (x.kind === 'agent' ? [[x.agent, x.round, x.findings ?? null]] : [])), [['reviewer', 1, 1], ['developer', 2, null], ['reviewer', 2, 0]], 'and what each round found: a plugin draws its way');
    assert.ok(!fs.existsSync(dir), 'the worktree is gone once it is done');
  } finally {
    h.hooks.dispose();
  }
});

/** The pull request gets another commit, `new.js`, which `gh` tells of too; its new head. */
function moveOn(api: string): string {
  git(api, 'fetch', '-q', 'origin', 'refs/pull/12/head');
  git(api, 'switch', '-q', '--detach', 'FETCH_HEAD');
  fs.writeFileSync(path.join(api, 'new.js'), 'module.exports = 1;\n');
  git(api, 'add', '.');
  git(api, 'commit', '-q', '-m', 'more');
  git(api, 'push', '-q', 'origin', 'HEAD:refs/pull/12/head', 'HEAD:refs/heads/feat/cap');
  const head = git(api, 'rev-parse', 'HEAD');
  git(api, 'switch', '-q', 'main');
  return head;
}

test("PR fix: a review of a pull request whose task was deleted starts at the pull request's commit, and what that task left is neither used nor lost", async () => {
  const { ws, api, sha } = fixWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2' });
  h.engine.cli = fakeGh(sha, []);
  try {
    const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
    assert.equal((await runTask(h.engine, taskId)).checkpoint?.id, 'confirm-push');
    const dir = workspaceLayout(ws).worktree(taskId, 'api');
    const branch = `claudestrator/${taskId}`;
    const fixed = git(api, 'rev-parse', branch);
    // Deleted with its worktree left behind, as before that went with it, and unsaved work in it.
    fs.writeFileSync(path.join(dir, 'leftover.txt'), 'left\n');
    await h.engine.remove(taskId);
    assert.throws(() => git(api, 'config', '--get', `branch.${branch}.claudestratorTask`), 'the branch names no task any more');
    const head = moveOn(api);
    h.engine.cli = fakeGh(head, []);

    assert.equal((await h.engine.start({ text: PR, scenario: 'pr-fix' })).taskId, taskId, 'the id comes back');
    await assert.rejects(h.engine.run(taskId), (e: { code?: string; message: string }) => e.code === 'pr_checkout_failed' && e.message.includes(dir) && /uncommitted changes \(leftover\.txt\)/.test(e.message));
    assert.equal(fs.readFileSync(path.join(dir, 'leftover.txt'), 'utf8'), 'left\n');

    fs.rmSync(path.join(dir, 'leftover.txt'));
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint?.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
    const first = await h.engine.svc.readArtifact(taskId, 'reviews/r1/diff.patch');
    assert.match(first, /\+\+\+ b\/new\.js/, "the pull request's new commit is reviewed");
    assert.doesNotMatch(first, /feature\.txt/, "without the deleted task's fixes");
    assert.equal(git(dir, 'rev-parse', 'HEAD~1'), head, 'its own fixes start there too');
    assert.equal(git(api, 'rev-parse', `${branch}-old`), fixed, 'the fixes of the deleted task are kept aside');
    assert.ok((await h.engine.svc.events(taskId)).some((e) => e.type === 'note' && e.message.includes(`it is ${branch}-old now`)), 'and the log says where');

    // The host removes the worktree with the task; fixes that are on the pull request leave no branch aside.
    git(api, 'push', '-q', 'origin', `${branch}:refs/pull/12/head`, `${branch}:refs/heads/feat/cap`);
    assert.deepEqual(await h.engine.cleanup(taskId), [{ repo: 'api', status: 'removed' }]);
    await h.engine.remove(taskId);
    const pushed = git(api, 'rev-parse', branch);
    h.engine.cli = fakeGh(pushed, []);
    await h.engine.start({ text: PR, scenario: 'pr-fix' });
    await runTask(h.engine, taskId);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), pushed, 'the fix it makes is on the pull request already');
    assert.equal(git(api, 'branch', '--list', `${branch}-old*`, '--format=%(refname:short)'), `${branch}-old`);
  } finally {
    h.hooks.dispose();
  }
});

test('PR fix: a worktree you switched to your own branch is not rebuilt over your work, and a task gone on with later, its pull request moved, keeps its fixes', async () => {
  const { ws, api, sha } = fixWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2' });
  h.engine.cli = fakeGh(sha, []);
  let again: typeof h | undefined;
  try {
    const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
    assert.equal((await runTask(h.engine, taskId)).checkpoint?.id, 'confirm-push');
    const dir = workspaceLayout(ws).worktree(taskId, 'api');
    const fixed = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'switch', '-q', '-c', 'mine');
    moveOn(api);

    // Another window goes on with it: nothing it knows of the task but the log.
    again = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2' });
    const { engine } = again;
    engine.cli = fakeGh(sha, []);
    await engine.answer({ taskId, checkpointId: 'confirm-push', option: 'change', args: { feedback: 'Name the cap' } });
    await waitFor(() => !engine.isRunning(taskId));
    assert.match(String(engine.lastError(taskId)?.message), /it was switched to the branch mine\. Keep what you need/);
    fs.writeFileSync(path.join(dir, 'mine.txt'), 'mine\n');
    await assert.rejects(engine.run(taskId), /uncommitted changes \(mine\.txt\)/);
    assert.equal(fs.readFileSync(path.join(dir, 'mine.txt'), 'utf8'), 'mine\n');

    fs.rmSync(path.join(dir, 'mine.txt'));
    git(dir, 'switch', '-q', `claudestrator/${taskId}`);
    const s = await runTask(engine, taskId);
    assert.equal(s.checkpoint?.id, 'confirm-push', JSON.stringify(engine.lastError(taskId)));
    git(dir, 'merge-base', '--is-ancestor', fixed, 'HEAD');
    assert.equal(git(api, 'branch', '--list', '*-old'), '');
  } finally {
    h.hooks.dispose();
    again?.hooks.dispose();
  }
});

test('PR fix: one whose first round passes has nothing to push, and offers its review to post', async () => {
  const { ws, sha } = fixWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: '[]' });
  h.engine.cli = fakeGh(sha, []);
  try {
    const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'post-review', JSON.stringify(h.engine.lastError(taskId)));
    assert.deepEqual((await h.engine.svc.events(taskId)).flatMap((e) => (e.type === 'stage_started' ? [e.agent] : [])), ['reviewer']);
    const d = await view.detail(h.engine, taskId);
    assert.equal(d.steps.some((x) => x.kind === 'agent' && x.agent === 'developer'), false, 'the fixer never ran');
    assert.equal(d.steps.some((x) => x.kind === 'finish' && x.id === 'commit'), false, 'no commit or push to come');
    assert.match((await h.engine.checkpointContext(s, s.checkpoint)).text, /reviewer read it/, 'its verdict is what would be posted');
  } finally {
    h.hooks.dispose();
  }
});

test('PR fix: a branch someone pushed to since is not overwritten, and a fork is not pushed to', async () => {
  const { ws, api, sha, bare } = fixWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2' });
  h.engine.cli = fakeGh(sha, []);
  try {
    const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
    assert.equal((await runTask(h.engine, taskId)).checkpoint!.id, 'confirm-push');
    // Someone else pushes to the pull request meanwhile.
    git(api, 'fetch', '-q', 'origin', 'feat/cap');
    git(api, 'switch', '-q', '-c', 'theirs', 'FETCH_HEAD');
    fs.writeFileSync(path.join(api, 'theirs.txt'), 'theirs\n');
    git(api, 'add', '.');
    git(api, 'commit', '-q', '-m', 'theirs');
    git(api, 'push', '-q', 'origin', 'theirs:feat/cap');
    git(api, 'switch', '-q', 'main');
    const theirs = git(bare, 'rev-parse', 'refs/heads/feat/cap');

    await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'push', args: { confirmed: true } });
    await waitFor(() => !h.engine.isRunning(taskId));
    assert.match(String(h.engine.lastError(taskId) && h.engine.lastError(taskId)!.message), /feat\/cap has commits the review did not read/);
    assert.equal(git(bare, 'rev-parse', 'refs/heads/feat/cap'), theirs, 'theirs stays');
  } finally {
    h.hooks.dispose();
  }

  const fork = fixWorkspace();
  const h2 = await harness(fork.ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2' });
  h2.engine.cli = fakeGh(fork.sha, [], { fork: true });
  try {
    const { taskId } = await h2.engine.start({ text: PR, scenario: 'pr-fix' });
    const s = await runTask(h2.engine, taskId);
    assert.equal(s.spec!.pr!.fork, true);
    assert.deepEqual(s.checkpoint!.options, ['change', 'local'], 'its fixes stay here');
    await assert.rejects(h2.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'push', args: { confirmed: true } }), /not an option/);
  } finally {
    h2.hooks.dispose();
  }
});

/** The fix scenario with its `pr.push`, and a check of api that leaves a mark when it runs. */
const pushing = (pr: string, mark: string): string => `repos:\n  api:\n    gates:\n      - name: lint\n        cmd: touch ${JSON.stringify(mark)}\nscenarios:\n  pr-fix:\n    label: PR fix\n    pr: ${pr}\n    agents:\n      - loop:\n          rounds: 3\n          steps: [developer, reviewer]\n`;

test('PR fix: pr.push auto pushes the fixes of your own pull request unasked, and postWhen auto puts its review in place of your last; local keeps them without asking', async () => {
  for (const push of ['auto', 'local'] as const) {
    const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-mark-')), 'ran');
    const w = prWorkspace(pushing(`{ push: ${push}, postWhen: auto }`, mark));
    git(w.api, 'push', '-q', 'origin', `${w.sha}:refs/heads/feat/cap`);
    const bare = path.join(w.ws, 'api-remote.git');
    const h = await harness(w.ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2' });
    // Your review's comment from before, and one that only looks like it, by someone else.
    const comments = [{ id: 7, login: 'me', body: '<!-- claudestrator:review -->\n\nold' }, { id: 8, login: 'eve', body: '<!-- claudestrator:review -->\n\nnot yours' }];
    h.engine.cli = fakeGh(w.sha, [], { comments });
    try {
      const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
      const s = await runTask(h.engine, taskId);
      assert.equal(s.spec!.pr!.notYours, undefined, 'you opened it and made its commits');
      assert.equal(s.checkpoint, null, `${push}: nothing to ask (${JSON.stringify(h.engine.lastError(taskId))})`);
      assert.ok(fs.existsSync(mark), "its checks ran: it is your own code");
      if (push === 'auto') {
        assert.equal(s.outcome, 'posted', JSON.stringify(h.engine.lastError(taskId)));
        assert.equal(git(bare, 'rev-parse', 'refs/heads/feat/cap~1'), w.sha);
        assert.equal(comments.length, 2, 'no comment added');
        assert.match(comments[0]!.body, /Fixes pushed to `feat\/cap`/, 'yours is the one changed');
        assert.match(comments[1]!.body, /not yours/);
      } else {
        assert.equal(s.outcome, 'local');
        assert.equal(git(bare, 'rev-parse', 'refs/heads/feat/cap'), w.sha, 'nothing pushed');
        assert.equal(git(w.api, 'rev-parse', `claudestrator/${taskId}~1`), w.sha, "the fixes stay on the task's branch");
      }
    } finally {
      h.hooks.dispose();
    }
  }
});

test("PR fix: someone else's pull request asks before a push, says why, and its checks do not run here", async () => {
  const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-mark-')), 'ran');
  const w = prWorkspace(pushing('{ push: auto }', mark));
  const h = await harness(w.ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2' });
  h.engine.cli = fakeGh(w.sha, [], { commitsBy: ['me', 'mallory'] });
  try {
    const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.spec!.pr!.notYours, 'it has commits by mallory');
    assert.equal(s.checkpoint && s.checkpoint.id, 'confirm-push', 'auto does not push what is not yours');
    assert.equal(s.checkpoint!.reason, 'it has commits by mallory: its fixes go to it only if you push them');
    assert.deepEqual(s.checkpoint!.options, ['push', 'change', 'local']);
    assert.ok(!fs.existsSync(mark), 'its checks did not run');
    assert.ok((await h.engine.svc.events(taskId)).some((e) => e.type === 'note' && /The checks of api did not run: the pull request is not yours \(it has commits by mallory\)/.test(e.message)));
  } finally {
    h.hooks.dispose();
  }
});

test("PR fix: the worktree it fixes in gets the repo's worktree files and setup once, before the review reads it", async () => {
  const w = prWorkspace(CONFIG.replace('  api: {}\n', '  api:\n    worktree:\n      copy: [.env.test]\n      setup: ["echo junk > junk.txt"]\n'));
  git(w.api, 'push', '-q', 'origin', `${w.sha}:refs/heads/feat/cap`);
  const h = await harness(w.ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: '[]' });
  h.engine.cli = fakeGh(w.sha, []);
  try {
    const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
    await runTask(h.engine, taskId);
    const notes = (await h.engine.svc.events(taskId)).flatMap((e) => (e.type === 'note' ? [e.message] : []));
    assert.equal(notes.filter((m) => /^api: worktree\.copy: not in your checkout.*`\.env\.test`/.test(m)).length, 1, JSON.stringify(notes));
    assert.equal(notes.filter((m) => /^api: worktree\.setup changed .*`junk\.txt`/.test(m)).length, 1, 'its setup ran once');
  } finally {
    h.hooks.dispose();
  }
});

test('PR fix: sent back before the push, its fixes change on the same branch and are reviewed again', async () => {
  const { ws, api, sha } = fixWorkspace();
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: FINDINGS, FAKE_PR_FIXED: '2', FAKE_DEV_HEEDS: '1' });
  h.engine.cli = fakeGh(sha, []);
  try {
    const { taskId } = await h.engine.start({ text: PR, scenario: 'pr-fix' });
    await runTask(h.engine, taskId);
    await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'change', args: { feedback: 'Refuse it with a clear message' } });
    const s = await waitFor(async () => {
      const st = await h.engine.svc.state(taskId);
      return !h.engine.isRunning(taskId) && st.checkpoint ? st : null;
    });
    assert.equal(s.checkpoint!.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
    assert.equal(s.review.round, 3);
    const branch = `claudestrator/${taskId}`;
    assert.equal(git(api, 'show', `${branch}:feature.txt`), 'feature\nRefuse it with a clear message');
    assert.equal(git(api, 'rev-parse', `${branch}~2`), sha, 'a commit for the fixes, and one for what you asked');
  } finally {
    h.hooks.dispose();
  }
});
