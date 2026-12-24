// The question whether to push: what it shows of the change, the PR as you want it opened, and sending the work back.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { AtlassianClient } from '../src/atlassian';
import { checksOf } from '../src/gates';
import { filesOf } from '../src/git';
import { splitPatch } from '../src/patch';
import { git, harness, only, remoteSetup, runTask, waitFor, workspace } from './helpers/e2e';

const DELIVER = 'pipeline: [planner, developer, reviewer]\nrepos:\n  api: {}\n';

test('git: the files of a diff, each with its lines, a rename under both names, a file that is not text without lines', () => {
  const names = ['A', 'new file.ts', 'M', 'src/a.ts', 'R087', 'old.ts', 'dir/new.ts', 'D', 'gone.ts', 'M', 'logo.png', ''].join('\0');
  const counts = ['86\t0\tnew file.ts', '18\t31\tsrc/a.ts', '2\t1\t', 'old.ts', 'dir/new.ts', '0\t9\tgone.ts', '-\t-\tlogo.png', ''].join('\0');
  assert.deepEqual(filesOf(names, counts), [
    { path: 'new file.ts', state: 'new', added: 86, removed: 0 },
    { path: 'src/a.ts', state: 'changed', added: 18, removed: 31 },
    { path: 'dir/new.ts', state: 'renamed', from: 'old.ts', added: 2, removed: 1 },
    { path: 'gone.ts', state: 'deleted', added: 0, removed: 9 },
    { path: 'logo.png', state: 'changed', added: null, removed: null },
  ]);
  assert.deepEqual(filesOf('', ''), []);
});

test('checks: how each went the last time it ran, by repo', () => {
  assert.deepEqual(checksOf(['PASS api lint\nFAIL api unit tests (exit 1; cd api/. && npm test) log: /x\n    PASS inside its output', 'SKIP web: no changes', 'PASS api unit tests']), [
    { repo: 'api', name: 'lint', ok: true },
    { repo: 'api', name: 'unit tests', ok: true },
  ]);
});

test('push: the question shows each file and its patch, and the PR opens with the title, the words and the draft you chose', async () => {
  const ws = workspace(['api'], `${DELIVER}policy: { draftPrsOnly: false }\n`);
  const { path: PATH } = remoteSetup(ws, '#!/bin/sh\nexit 0\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', PATH });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint!.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
    const ctx = await h.engine.checkpointContext(s, s.checkpoint!);
    assert.deepEqual(ctx.changes, [{ repo: 'api', path: 'feature.txt', state: 'new', added: 1, removed: 0 }]);
    assert.deepEqual(ctx.pr, { title: 'feat: add the feature', summary: 'Add the feature to every repo.', draftOnly: false });
    const { patch, cut } = await h.engine.fileDiff(taskId, { repo: 'api', file: 'feature.txt' });
    assert.match(patch, /^diff --git a\/feature\.txt b\/feature\.txt\nnew file mode[\s\S]*\n\+feature\n$/);
    assert.equal(cut, false);
    assert.deepEqual(await h.engine.fileDiff(taskId, { repo: 'api', file: '../../etc/passwd' }), { patch: '', cut: false }, 'only a file of the change');
    await assert.rejects(h.engine.fileDiff(taskId, { repo: 'nope', file: 'feature.txt' }), /no longer asks/);

    await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'push', args: { confirmed: true, pr: { title: 'feat(api):\n cap the bets', summary: 'Bets are capped.\n\nPer operator.', draft: true } } });
    const done = await waitFor(async () => (h.engine.isRunning(taskId) ? null : h.engine.svc.state(taskId)));
    assert.equal(done.outcome, 'published', JSON.stringify(h.engine.lastError(taskId)));
    const args = fs.readFileSync(path.join(h.state, 'pr-api.args'), 'utf8').split('\n');
    assert.equal(args[args.indexOf('--title') + 1], 'feat(api): cap the bets', 'on one line');
    assert.ok(args.includes('--draft'));
    assert.match(fs.readFileSync(path.join(h.state, 'pr-api.body'), 'utf8'), /^## What\n\nBets are capped\.\n\nPer operator\.\n\n## Why/, 'your words where the plan\'s summary was, the rest as ever');
    assert.equal(git(path.join(ws, 'api'), 'log', '-1', '--format=%s'), 'feat: add the feature', 'the commit was made before you were asked');
  } finally {
    h.hooks.dispose();
  }
});

test('push: left as it was, a PR opens as the task made it, and as a draft where only drafts may open', async () => {
  const ws = workspace(['api'], DELIVER);
  const { path: PATH } = remoteSetup(ws, '#!/bin/sh\nexit 0\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', PATH });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
    const s = await runTask(h.engine, taskId);
    assert.equal((await h.engine.checkpointContext(s, s.checkpoint!)).pr!.draftOnly, true);
    await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'push', args: { confirmed: true, pr: { title: ' ', draft: false } } });
    await waitFor(async () => !h.engine.isRunning(taskId));
    const args = fs.readFileSync(path.join(h.state, 'pr-api.args'), 'utf8').split('\n');
    assert.equal(args[args.indexOf('--title') + 1], 'feat: add the feature');
    assert.ok(args.includes('--draft'), 'policy.draftPrsOnly holds');
  } finally {
    h.hooks.dispose();
  }
});

test('push: sent back, the work goes through its developer and its review again with your words, then asks again', async () => {
  for (const [name, config, loop] of [['with a review loop', DELIVER, true], ['with none', 'pipeline: [planner, developer]\nrepos:\n  api: {}\n', false]] as const) {
    const ws = workspace(['api'], config);
    const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_DEV_HEEDS: '1' });
    try {
      const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
      const s = await runTask(h.engine, taskId);
      assert.ok(s.checkpoint!.options.includes('change'));
      await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'change', args: { feedback: 'Cap it per operator' } });
      const again = await waitFor(async () => {
        const st = await h.engine.svc.state(taskId);
        return !h.engine.isRunning(taskId) && st.checkpoint ? st : null;
      });
      assert.equal(again.checkpoint!.id, 'confirm-push', `${name}: ${JSON.stringify(h.engine.lastError(taskId))}`);
      const prompt = fs.readFileSync(path.join(h.state, 'prompt-developer.txt'), 'utf8');
      assert.match(prompt, /Feedback from the user, verbatim:\nCap it per operator/, name);
      if (loop) assert.match(prompt, /The review passed\. The user read the change before the push and sends it back/);
      const started = only(await h.engine.svc.events(taskId), 'stage_started').map((e) => e.agent);
      assert.deepEqual(started, loop ? ['planner', 'developer', 'reviewer', 'developer', 'reviewer'] : ['planner', 'developer', 'developer'], name);
      assert.equal(again.review.round, loop ? 2 : 1);
      const ctx = await h.engine.checkpointContext(again, again.checkpoint!);
      assert.equal(ctx.changes!.find((f) => f.path === 'feature.txt')!.added, 2, `${name}: the question shows the change as it is now`);
      assert.equal(git(path.join(ws, 'api'), 'show', 'HEAD:feature.txt'), 'feature\nCap it per operator');
    } finally {
      h.hooks.dispose();
    }
  }
});

test('patch: a review\'s diff as a list of files, a removed line that reads like a header left in its file', () => {
  const diff = [
    '################ api (#4: feat/cap → main, at 4f2c1a9)',
    'diff --git a/src/a.sql b/src/a.sql', 'index 1..2 100644', '--- a/src/a.sql', '+++ b/src/a.sql', '@@ -1,2 +1,2 @@', '--- an old comment', '+-- a new one', ' select 1;',
    'diff --git a/old.ts b/new.ts', 'similarity index 100%', 'rename from old.ts', 'rename to new.ts',
    'diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
    'diff --git a/my logo.png b/my logo.png', 'new file mode 100644', 'Binary files /dev/null and b/my logo.png differ', '',
  ].join('\n');
  const files = splitPatch(diff);
  assert.deepEqual(files.map(({ patch: _patch, ...f }) => f), [
    { path: 'src/a.sql', state: 'changed', added: 1, removed: 1 },
    { path: 'new.ts', state: 'renamed', from: 'old.ts', added: 0, removed: 0 },
    { path: 'gone.ts', state: 'deleted', added: 0, removed: 1 },
    { path: 'my logo.png', state: 'new', added: null, removed: null },
  ]);
  assert.match(files[0]!.patch, /^diff --git a\/src\/a\.sql[\s\S]* select 1;\n$/);
  assert.deepEqual(splitPatch(''), []);
});

test('push: a Jira task may name its pull requests on the issue, drafts called so', async () => {
  const ws = workspace(['api'], `${DELIVER}policy: { draftPrsOnly: false }\n`);
  const { path: PATH } = remoteSetup(ws, '#!/bin/sh\nexit 0\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', PATH });
  const said: string[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') said.push(String(init.body));
    return new Response(JSON.stringify(init.method === 'POST' ? { id: '9' } : { key: 'SHOP-7', fields: { summary: 'Add the feature', description: 'It is missing.', issuetype: { name: 'Task' } } }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  h.engine.atlassian = () => new AtlassianClient({ site: 'acme.atlassian.net', email: 'dev@example.com', token: 't' }, { fetch, sleep: async () => {} });
  try {
    const { taskId } = await h.engine.start({ text: 'SHOP-7', auto: true });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint?.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
    assert.ok(s.checkpoint!.options.includes('push-comment'));
    await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'push-comment', args: { confirmed: true, pr: { draft: true } } });
    const done = await waitFor(async () => (h.engine.isRunning(taskId) ? null : h.engine.svc.state(taskId)));
    assert.equal(done.outcome, 'published', JSON.stringify(h.engine.lastError(taskId)));
    const prs = said.filter((x) => x.includes('in merge order'));
    assert.equal(prs.length, 1, 'said once');
    assert.match(prs[0]!, /Draft PRs, in merge order:.*api: .*https:\/\/github\.com\/acme\/api\/pull\/7/s);
  } finally {
    h.hooks.dispose();
  }
});
