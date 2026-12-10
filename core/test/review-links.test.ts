// Reviews started from the links of several pull requests (review-links.ts), and which scenarios take one (takesPr).
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { loadConfig } from '../src/config';
import { buildPipeline, takesPr } from '../src/pipeline';
import { MAX_REVIEWS, startReviews } from '../src/review-links';
import type { ComposerArgs } from '../src/wire';
import { harness, runTask } from './helpers/e2e';
import { fakeGh, prWorkspace } from './helpers/pr';

const PR = 'https://github.com/acme/api/pull/12';

/** Starts nothing: what it was asked to. */
function recorder() {
  const asked: ComposerArgs[] = [];
  return { asked, start: async (a: ComposerArgs) => (asked.push(a), { taskId: `T-${asked.length}`, created: true }) };
}

test('review links: one task a pull request, however its link is written and wherever it stands', async () => {
  const { asked, start } = recorder();
  const text = `${PR}\n  <https://github.com/Acme/API/pull/12/files>, https://gitlab.com/acme/web/-/merge_requests/7/diffs; (https://bitbucket.org/acme/pay/pull-requests/3).`;
  const r = await startReviews({ text, scenario: 'pr-fix', once: false, start });
  assert.deepEqual(asked, [
    { text: PR, scenario: 'pr-fix' },
    { text: 'https://gitlab.com/acme/web/-/merge_requests/7/diffs', scenario: 'pr-fix' },
    { text: 'https://bitbucket.org/acme/pay/pull-requests/3', scenario: 'pr-fix' },
  ]);
  assert.deepEqual(r.map((x) => x.started?.taskId), ['T-1', 'T-2', 'T-3']);
});

test('review links: what is no pull request starts nothing, words and flags included; too many, or none, is refused whole', async () => {
  const { asked, start } = recorder();
  const r = await startReviews({ text: `https://github.com/acme/api/issues/4 --auto ${PR}`, scenario: 'pr-fix', once: true, start });
  assert.deepEqual(r.map((x) => [x.link, x.error]), [['https://github.com/acme/api/issues/4', 'not a link to a pull request'], ['--auto', 'not a link to a pull request'], [PR, undefined]]);
  assert.deepEqual(asked, [{ text: PR, scenario: 'pr-fix', once: true }]);

  await assert.rejects(startReviews({ text: ' ,\n', scenario: 'pr-fix', once: false, start }), /Paste the link/);
  const many = Array.from({ length: MAX_REVIEWS + 1 }, (_, i) => `https://github.com/acme/api/pull/${i + 1}`).join('\n');
  await assert.rejects(startReviews({ text: many, scenario: 'pr-fix', once: false, start }), /at most 20/);
  assert.equal(asked.length, 1);
});

test('review links: a pull request of a repo the workspace does not have says so, and the next one is reviewed', async () => {
  const { ws, sha } = prWorkspace('repos:\n  api: {}\nscenarios:\n  pr-fix:\n    label: PR fix\n    agents:\n      - loop: { rounds: 3, steps: [developer, reviewer] }\n  build:\n    label: Build\n    agents: [developer, reviewer]\n  look:\n    label: Look\n    agents: [reviewer]\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PR_FINDINGS: '[]' });
  h.engine.cli = fakeGh(sha, []);
  try {
    const go = (once: boolean) => startReviews({ text: `https://github.com/acme/other/pull/3\n${PR}`, scenario: 'pr-fix', once, start: (a) => h.engine.start(a) });
    const [other, api] = await go(false);
    assert.match(other!.error!, /no repo of this workspace has acme\/other/);
    assert.equal(other!.started, undefined);
    assert.equal(api!.ref, 'acme/api#12');
    const { taskId } = api!.started!;
    const s = await runTask(h.engine, taskId);
    assert.equal(s.scenarioName, 'pr-fix');
    assert.equal(s.checkpoint!.id, 'post-review');
    assert.deepEqual((await go(true))[1]!.started, { taskId, created: false, skipped: 'running' });

    const c = await loadConfig({ workspace: ws });
    assert.ok(c.ok);
    const takes = Object.keys(c.config.custom).filter((scenario) => takesPr(buildPipeline(c.config, { scenario })));
    assert.ok(takes.includes('pr-fix') && takes.includes('look') && takes.includes('pr-review'));
    assert.ok(!takes.includes('cover-tests') && !takes.includes('investigate'), 'a plan or a report is no review');
  } finally {
    h.hooks.dispose();
  }
});
