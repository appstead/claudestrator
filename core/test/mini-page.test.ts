// The phone's own screens (page/mini.ts): the bar along the bottom with what waits, Apps, an app's news, Setup, and
// Telegram's Back.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { pageViews } from './helpers/page-view';

const menu = (plugin: string, title: string) => ({ plugin, file: `/p/${plugin}`, scope: 'user', title, pages: [{ page: 'a', title: 'First' }, { page: 'b', title: 'Second' }] });
const task = (group: string) => ({ status: { group } });
const NEWS = {
  '/p/githor': { title: '7 pull requests to review', count: 7, tone: 'plain', items: [{ page: 'a', title: 'Rate <limits>', text: 'api #412' }] },
  '/p/cchand': { title: 'A session asks you', count: 1, tone: 'you', items: [{ page: 'a', title: 'Which currency?' }] },
};
const SETUP = [{ name: 'agents', label: 'Agents', icon: 'users' }, { name: 'plugins', label: 'Plugins', icon: 'puzzle' }];

function phone(route: object, { globals = {}, overview = {} }: { globals?: object; overview?: object } = {}) {
  const back = { shown: false, press: () => {}, show() { this.shown = true; }, hide() { this.shown = false; }, onClick(fn: () => void) { this.press = fn; } };
  const S = { route, ui: {}, overview: { tasks: [task('attention'), task('attention'), task('running')], pluginMenus: [menu('githor', 'Git'), menu('cchand', 'Cloud'), menu('jiraffe', 'Jira')], pluginNews: NEWS, ...overview } };
  const page = pageViews('mini.js', {
    S,
    shell: { SETUP, okConfig: () => ({ agents: [{}, {}] }), newsBadge: (file: string) => `<b data-news="${file}"></b>`, accountFoot: () => '<account>' },
    globals: { Telegram: { WebApp: { BackButton: back } }, ...globals },
  });
  const draw = (to: { name: string }) => {
    S.route = to;
    (page.CS.drawPhone as () => void)();
  };
  return { ...page, S, back, draw };
}

test("the phone's bar: four places with what waits in them; a task has the foot of the screen to itself, and Back leads out of it", () => {
  const p = phone({ name: 'home' });
  p.draw({ name: 'home' });
  const nav = () => [...p.regions['phone-nav']!.matchAll(/<button class="(active)?"[^>]*data-name="(\w+)"[^>]*>.*?(?:<span class="nb you">(\d+)<\/span>)?<\/span>/g)].map((m) => [m[2], m[1] === 'active', m[3]]);
  assert.deepEqual(nav(), [['home', true, '2'], ['tasks', false, undefined], ['apps', false, '1'], ['more', false, undefined]], 'one app waits for you, however much the others have');
  assert.match(p.regions['phone-new']!, /data-action="new-task"/);
  assert.equal(p.back.shown, false);

  p.draw({ name: 'tasks' });
  p.draw({ name: 'task' });
  assert.equal(p.regions['phone-nav'], '');
  assert.equal(p.regions['phone-new'], '');
  assert.equal(p.back.shown, true);
  p.back.press();
  assert.deepEqual(p.went.at(-1), { name: 'tasks' }, 'where you were');

  p.draw({ name: 'agents' });
  assert.deepEqual(nav().filter((t) => t[1]).map((t) => t[0]), ['more']);
  p.back.press();
  assert.deepEqual(p.went.at(-1), { name: 'more' });
  p.draw({ name: 'app' });
  p.back.press();
  assert.deepEqual(p.went.at(-1), { name: 'apps' });
});

test("the phone's Apps: what waits for you in each; an app shows its news and says where it opens", async () => {
  const p = phone({ name: 'apps' });
  await p.views.apps!.enter({ name: 'apps' });
  const rows = [...p.regions['phone-apps']!.matchAll(/data-file="([^"]+)">.*?<b>(\w+)<\/b><span>([^<]*)</g)].map((m) => m.slice(1));
  assert.deepEqual(rows, [['/p/githor', 'Git', '7 pull requests to review'], ['/p/cchand', 'Cloud', 'Which currency?'], ['/p/jiraffe', 'Jira', 'Nothing new']]);
  p.views.apps!.actions!['phone-app']!({ dataset: { file: '/p/githor' } });
  assert.deepEqual(p.went, [{ name: 'app', plugin: '/p/githor' }]);

  p.S.route = { name: 'app', plugin: '/p/githor' };
  await p.views.app!.enter(p.S.route);
  assert.match(p.regions['phone-app']!, /<b>Rate &lt;limits&gt;<\/b><span>api #412<\/span>.*And 6 more\..*Git opens in Claudestrator on the computer: First, Second\./s);
  p.S.route = { name: 'app', plugin: '/p/gone' };
  await p.views.app!.refresh!();
  assert.match(p.regions['phone-app']!, /not here any more/);
});

test("the phone's edges: Telegram draws its header and its bar in the page's own colours, again as the palette changes", () => {
  const set: [string, string][] = [];
  const observed: (() => void)[] = [];
  const ground: Record<string, string | null> = { 'var(--cs-bg-frame)': '#131117', 'var(--cs-bg-app)': '#1b1920' };
  const WebApp = { setHeaderColor: (c: string) => set.push(['header', c]), setBottomBarColor: (c: string) => set.push(['bar', c]), setBackgroundColor: (c: string) => set.push(['ground', c]) };
  let probes = 0;
  pageViews('mini.js', {
    S: { overview: null },
    shell: { SETUP, hexOf: (c: string) => ground[c] ?? null },
    globals: { Telegram: { WebApp } },
    dom: {
      document: { body: { append: () => probes++ }, documentElement: {}, createElement: () => ({ style: {}, remove: () => probes-- }) },
      getComputedStyle: (el: { style: { color: string } }) => el.style,
      MutationObserver: class { constructor(fn: () => void) { observed.push(fn); } observe() {} },
    },
  });
  assert.equal(observed.length, 2, "the body's class, and the root's palette");
  observed[1]!();
  assert.deepEqual(set, [['header', '#131117'], ['bar', '#131117'], ['ground', '#1b1920']]);
  assert.equal(probes, 0, 'nothing is left on the page');
  ground['var(--cs-bg-frame)'] = null;
  observed[0]!();
  assert.deepEqual(set.slice(3), [['ground', '#1b1920']], 'a colour that cannot be told is left as it was');
});

test("the phone's Setup: what it may look at, the account, and the other folders open on the computer", async () => {
  const one = phone({ name: 'more' }, { globals: { __csWorkspaces: { current: 'a', list: [{ id: 'a', name: 'shop' }] } } });
  await one.views.more!.enter({ name: 'more' });
  assert.match(one.regions['phone-more']!, /data-name="agents".*<span>2 agents<\/span>.*data-name="plugins".*<account>/s);
  assert.doesNotMatch(one.regions['phone-more']!, /<select/, 'one folder: nothing to switch');

  const switched: string[] = [];
  const two = phone({ name: 'more' }, { globals: { __csWorkspaces: { current: 'b', list: [{ id: 'a', name: 'shop' }, { id: 'b', name: 'lab' }] }, __csSwitchWorkspace: (id: string) => switched.push(id) } });
  await two.views.more!.enter({ name: 'more' });
  assert.match(two.regions['phone-more']!, /<option value="b" selected>lab</);
  two.views.more!.changes!['phone-workspace']!({ value: 'a' });
  assert.deepEqual(switched, ['a']);
});
