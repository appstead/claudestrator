// The Repos page (page/config.ts): saving a repo under another name.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { pageViews } from './helpers/page-view';

const repo = (name: string) => ({ name, path: name, baseBranch: 'main', gates: [], stack: [], suggested: [], services: [], servicesWaiting: [], worktreeSetup: [], lastRuns: {} });

test('repos page: a repo is not saved under a name another one has; a free one is', async () => {
  const toasts: string[] = [];
  const saved: { params: { name: string; oldName: string } }[] = [];
  const { views } = pageViews('config.js', {
    S: { overview: null },
    answers: { repos: { ok: true, repos: [repo('api'), repo('web')], detected: [], context: [], errors: [] } },
    shell: { toast: (text: string) => void toasts.push(text), save: async (args: (typeof saved)[number]) => (saved.push(args), true) },
    dom: { document: { body: {}, addEventListener() {} } },
  });
  const v = views.repos as (typeof views)[string] & { load(): Promise<void>; draft(name: string): { name: string } };
  await v.load();
  const button = { dataset: { repo: 'api' } };

  v.draft('api').name = 'web';
  await v.actions!['repo-save']!(button);
  assert.deepEqual(toasts, ['There is a repository named web already: pick another name']);
  assert.equal(saved.length, 0);

  v.draft('api').name = 'backend';
  await v.actions!['repo-save']!(button);
  assert.deepEqual(saved.map(({ params }) => [params.oldName, params.name]), [['api', 'backend']]);
});
