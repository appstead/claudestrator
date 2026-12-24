// The first run (page/setup.ts): which repositories may be changed, what else to bring in, and what is written of it.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { pageViews } from './helpers/page-view';

const cli = (ok: boolean, more: object = {}) => ({ ok, installed: ok, account: null, error: null, ...more });
const health = (more: object = {}) => ({ checking: false, claude: cli(true), git: cli(true), gh: cli(true, { account: 'ann' }), glab: cli(false), ...more });
const daysAgo = (n: number): string => new Date(Date.now() - n * 24 * 3600 * 1000).toISOString();
const repo = (name: string, more: object = {}) => ({ name, path: name, dir: `/ws/${name}`, role: undefined, baseBranch: 'main', stack: ['TypeScript'], gates: [{ name: 'lint', cmd: 'npm run lint' }, { name: 'test', cmd: 'npm test' }], lastCommit: daysAgo(3), ...more });
const plugin = (name: string, installed?: string) => ({ name, title: name, description: '', icon: null, installed });

async function firstRun({ repos = [repo('api'), repo('web')], tools = {}, plugins = [] as object[], setup = { file: 'x' } as object | null } = {}) {
  const installed: string[] = [];
  const page = pageViews('setup.js', {
    S: { overview: { root: '/ws', rootName: 'acme', hasConfig: false, languages: ['English'], account: { email: 'a@example.com' }, health: health(tools) } },
    answers: { detect: { repos }, pluginCatalog: { plugins }, setup },
    shell: { installPlugin: async (_from: string, name: string) => (installed.push(name), true) },
  });
  const view = page.views.setup as unknown as { enter(r: object): Promise<void>; create(): Promise<void>; toggleApp(n: string): void; repos: { on: boolean; gates: { on: boolean }[] }[] };
  await view.enter({ name: 'setup' });
  return { ...page, setup: view, installed, html: () => page.regions.setup! };
}

test('first run: the repositories found are ticked with their checks; one nobody touched for a year is not', async () => {
  const s = await firstRun({ repos: [repo('api'), repo('legacy', { lastCommit: daysAgo(800) }), repo('fresh', { lastCommit: null })] });
  assert.deepEqual(s.setup.repos.map((r) => r.on), [true, false, true]);
  assert.match(s.html(), /<b>api<\/b><span>TypeScript, checks: lint, test<\/span>/);
  assert.match(s.html(), /<b>legacy<\/b><span>last commit 2 years ago<\/span>/);
  await s.setup.create();
  const sent = s.asked.find(([m]) => m === 'setup')![1] as { repos: { name: string; gates: object[] }[]; gitMode: string; map: boolean };
  assert.deepEqual(sent.repos.map((r) => r.name), ['api', 'fresh']);
  assert.deepEqual(sent.repos[0]!.gates, [{ name: 'lint', cmd: 'npm run lint' }, { name: 'test', cmd: 'npm test' }]);
  assert.deepEqual([sent.gitMode, sent.map], ['branch', true]);
  assert.deepEqual(s.went, [{ name: 'home', compose: '' }]);
});

test('first run: the apps you pick are installed once the config is written, and not when it was not', async () => {
  const plugins = [plugin('githor'), plugin('jiraffe'), plugin('cchand', 'listed')];
  const s = await firstRun({ plugins });
  assert.doesNotMatch(s.html(), /cchand/, 'already here');
  s.setup.toggleApp('githor');
  s.setup.toggleApp('jiraffe');
  s.setup.toggleApp('jiraffe');
  assert.match(s.html(), /aria-checked="true" data-action="setup-app" data-name="githor"/);
  assert.match(s.html(), /aria-checked="false" data-action="setup-app" data-name="jiraffe"/);
  await s.setup.create();
  assert.deepEqual(s.installed, ['githor']);

  const failed = await firstRun({ plugins, setup: null });
  failed.setup.toggleApp('githor');
  await failed.setup.create();
  assert.deepEqual([failed.installed, failed.went], [[], []]);
});

test('first run: the tools in a line, with how to get what is missing', async () => {
  const says = async (tools: object) => (await firstRun({ tools })).html();
  assert.match(await says({}), /Claude Code is ready<\/h2><p>Signed in as a@example\.com\. Git and GitHub CLI as ann are here too\./);
  assert.match(await says({ gh: cli(false) }), /Git is here too\. To open pull requests on GitHub, run <code>gh auth login<\/code>/);
  assert.match(await says({ glab: cli(false, { installed: true }) }), /For GitLab, run <code>glab auth login<\/code>/);
  assert.match(await says({ claude: cli(false, { error: 'not <found>' }) }), /Claude Code is not ready<\/h2><p>not &lt;found&gt;\. Install it from/);
  assert.match(await says({ git: cli(false) }), /Git is not found/);
});

test('first run: a folder with no repositories can be opened all the same', async () => {
  const s = await firstRun({ repos: [] });
  assert.match(s.html(), /No git repositories in acme/);
  await s.setup.create();
  assert.deepEqual((s.asked.find(([m]) => m === 'setup')![1] as { repos: object[] }).repos, []);
});

test('first run: tools checked again are drawn at once, what you picked kept', async () => {
  const s = await firstRun({ tools: { gh: cli(false) } });
  s.setup.repos[1]!.on = false;
  const before = s.html();
  Object.assign((s.CS.S as { overview: { health: object } }).overview, { health: health() });
  await s.views.setup!.refresh!();
  assert.notEqual(s.html(), before);
  assert.deepEqual(s.setup.repos.map((r) => r.on), [true, false]);
});
