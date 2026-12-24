// The start screen (page/start.ts), run as the page runs it: the compiled script on a `window` of its own, with the
// shell (window.CS) reduced to what records what the screen draws, asks the host, and where it goes.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

interface Entry {
  dir: string;
  label: string;
  email?: string;
  current: boolean;
  loggedIn?: boolean;
  plan?: string;
}

/** A tile of the page as the drag and key handlers see it: its key, and `closest` finding itself. */
class Element {
  dataset: Record<string, string>;
  constructor(key: string) {
    this.dataset = { key };
  }
  closest(): Element {
    return this;
  }
  classList = { add() {}, remove() {}, contains: () => false };
}

type Handler = (e: Record<string, unknown>) => void;

interface StartScreenArgs {
  accounts: Entry[];
  order?: string[] | undefined;
  aliases?: Record<string, string> | undefined;
  answers?: Record<string, unknown> | undefined;
  /** The host's limits by folder, and whether you ticked Remember here. */
  limits?: Record<string, object> | undefined;
  kept?: boolean | undefined;
  /** The app opens on it. */
  launch?: boolean | undefined;
}

async function startScreen({ accounts, order = [], aliases = {}, answers = {}, limits = {}, kept = false, launch = false }: StartScreenArgs) {
  let html = '';
  const asked: [string, unknown][] = [];
  const went: unknown[] = [];
  const handlers: Record<string, Handler> = {};
  const region = { addEventListener: (type: string, fn: Handler) => void (handlers[type] = fn) };
  let data = { current: {}, accounts, signingIn: false, order, aliases, limits, kept };
  let loads = 0;
  const views: Record<string, { enter(r: unknown): Promise<void>; actions: Record<string, (el: unknown) => unknown>; changes: Record<string, (el: unknown) => unknown> }> = {};
  const aliasInput = { focused: false, focus() { this.focused = true; }, select() {} };
  const known: Record<string, unknown> = {
    views,
    LOGO: '<svg></svg>',
    accountKey: (a: { email?: string; dir: string }) => (a.email ? a.email.toLowerCase() : `dir:${a.dir}`),
    esc: (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    meter: (n: number) => `<meter>${n}</meter>`,
    resetIn: () => '3h 56m',
    tilde: (dir: string) => dir.replace(/^(\/Users|\/home)\/[^/]+/, '~'),
    icon: (name: string) => `<i data-icon="${name}"></i>`,
    patch: (_region: string, h: string) => ((html = h), true),
    call: async (method: string) => (method === 'accounts' ? (loads++, data) : {}),
    attempt: async (method: string, params: unknown) => {
      asked.push([method, JSON.parse(JSON.stringify(params ?? null))]);
      return method in answers ? answers[method] : true;
    },
    go: async (route: unknown) => void went.push(JSON.parse(JSON.stringify(route))),
    $: (sel: string) => (sel === '[data-region="start"]' ? region : sel === '.acc-alias' ? aliasInput : { innerHTML: '' }),
    $$: () => [],
  };
  const CS = new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : () => '') });
  const script = fs.readFileSync(path.join(__dirname, '..', 'page', 'start.js'), 'utf8');
  vm.runInNewContext(script, { window: { CS }, Element });
  await views.start!.enter({ name: 'start', ...(launch && { launch }) });
  /** The tiles' keys, in the order the page shows them. */
  const keys = () => [...html.matchAll(/class="acc-tile[^"]*" data-key="([^"]+)"/g)].map((m) => m[1]);
  const fire = (type: string, e: Record<string, unknown>) => handlers[type]!({ preventDefault() {}, ...e });
  /** What the host answers from now on (as after a change it made). */
  const hostHas = (next: Partial<typeof data>) => void (data = { ...data, ...next });
  return { html: () => html, keys, asked, went, fire, view: views.start!, aliasInput, loads: () => loads, hostHas };
}

const ME = '/Users/me';

test('start: the first time there is only the tile that adds an account, on its own', async () => {
  const s = await startScreen({ accounts: [] });
  assert.match(s.html(), /<h1>Welcome to Claudestrator<\/h1>/);
  assert.match(s.html(), /class="acc-tile add alone" data-action="start-add"/);
  assert.deepEqual(s.keys(), []);
  assert.doesNotMatch(s.html(), /start-back/, 'nowhere to go back to without an account');
});

test('start: one account signed in from two folders is one tile, working under the folder in use, its other folder counted', async () => {
  const s = await startScreen({ accounts: [
      { dir: `${ME}/.claude`, label: 'claude', email: 'Work@Example.com', current: false, loggedIn: true },
      { dir: `${ME}/.claude-work`, label: 'work', email: 'work@example.com', current: true, loggedIn: true, plan: 'team' },
      { dir: `${ME}/.claude-b`, label: 'b', email: 'b@example.com', current: false, loggedIn: false },
    ] });
  assert.deepEqual(s.keys(), ['work@example.com', 'b@example.com']);
  assert.match(s.html(), /class="acc-tile on" data-key="work@example.com" draggable="true">\s*<button class="acc-main" data-action="start-pick" data-key="work@example.com" aria-pressed="true"/, 'the one in use is picked');
  assert.match(s.html(), /Team, ~\/.claude-work \+1/);
  assert.equal((s.html().match(/aria-pressed="true"/g) || []).length, 1);
  assert.match(s.html(), /Signed out<\/span><span class="acc-meta wrap">Continue signs you in first/);
  assert.match(s.html(), /<h1>Who is working today\?<\/h1>/);
  assert.match(s.html(), /data-action="start-go">Continue as work@example.com</);
  assert.match(s.html(), /<button class="btn ghost sm start-back" data-action="go-home"/, 'back to the tasks, the account as it is');
});

test('start: tiles come in the order kept for them; the ones it does not name follow as they came', async () => {
  const s = await startScreen({ accounts: [
        { dir: `${ME}/.claude-a`, label: 'a', email: 'a@x.dev', current: false },
        { dir: `${ME}/.claude-b`, label: 'b', email: 'b@x.dev', current: false },
        { dir: `${ME}/.claude-c`, label: 'c', email: 'c@x.dev', current: false },
        { dir: `${ME}/.claude-new`, label: 'new', current: false },
      ], order: ['c@x.dev', 'a@x.dev', 'gone@x.dev'] });
  assert.deepEqual(s.keys(), ['c@x.dev', 'a@x.dev', 'b@x.dev', `dir:${ME}/.claude-new`]);
});

test('start: a tile dropped onto another swaps places with it, and the host keeps the order', async () => {
  const accounts = ['a', 'b', 'c'].map((n) => ({ dir: `${ME}/.claude-${n}`, label: n, email: `${n}@x.dev`, current: false }));
  const s = await startScreen({ accounts });
  const transfer = { setData() {}, effectAllowed: '' };
  s.fire('dragstart', { target: new Element('a@x.dev'), dataTransfer: transfer });
  s.fire('dragover', { target: new Element('c@x.dev') });
  s.fire('drop', { target: new Element('c@x.dev') });
  assert.deepEqual(s.keys(), ['c@x.dev', 'b@x.dev', 'a@x.dev']);
  assert.deepEqual(s.asked, [['setAccountOrder', { order: ['c@x.dev', 'b@x.dev', 'a@x.dev'] }]]);
});

test('start: Alt+→ swaps a tile with the next one; at the end it stays', async () => {
  const accounts = ['a', 'b'].map((n) => ({ dir: `${ME}/.claude-${n}`, label: n, email: `${n}@x.dev`, current: false }));
  const s = await startScreen({ accounts });
  s.fire('keydown', { target: new Element('a@x.dev'), altKey: true, key: 'ArrowRight' });
  assert.deepEqual(s.keys(), ['b@x.dev', 'a@x.dev']);
  s.fire('keydown', { target: new Element('a@x.dev'), altKey: true, key: 'ArrowRight' });
  s.fire('keydown', { target: new Element('b@x.dev'), altKey: false, key: 'ArrowRight' });
  assert.deepEqual(s.keys(), ['b@x.dev', 'a@x.dev']);
  assert.equal(s.asked.length, 1);
});

test('start: a tile picks the account, Continue works under it; a signed-out one is signed in to first', async () => {
  const s = await startScreen({ accounts: [
      { dir: `${ME}/.claude`, label: 'claude', email: 'a@x.dev', current: true, loggedIn: true },
      { dir: `${ME}/.claude-b`, label: 'b', email: 'b@x.dev', current: false, loggedIn: false },
    ] });
  await s.view.actions['start-go']!({ dataset: {} });
  assert.deepEqual(s.went, [{ name: 'home' }]);
  s.view.actions['start-pick']!({ dataset: { key: 'b@x.dev' } });
  assert.match(s.html(), /Continue as b@x.dev/);
  s.view.changes['start-keep']!({ checked: true });
  await s.view.actions['start-go']!({ dataset: {} });
  assert.deepEqual(s.asked, [['setAccount', { dir: `${ME}/.claude`, keep: false }], ['setAccount', { dir: `${ME}/.claude-b`, keep: true }], ['claudeLogin', null]]);
  assert.equal(s.went.length, 1, 'it stays on Start while you sign in');
});

test('start: the app passes it by once you had it remember the account, while that one is signed in', async () => {
  const accounts = [{ dir: `${ME}/.claude`, label: 'claude', email: 'a@x.dev', current: true, loggedIn: true }];
  assert.deepEqual((await startScreen({ accounts, kept: true, launch: true })).went, [{ name: 'home' }]);
  assert.deepEqual((await startScreen({ accounts, kept: true })).went, [], 'opened by you (Switch Account)');
  assert.deepEqual((await startScreen({ accounts, launch: true })).went, [], 'never ticked');
  assert.deepEqual((await startScreen({ accounts: [{ ...accounts[0]!, loggedIn: false }], kept: true, launch: true })).went, []);
});

test('start: a tile shows the limits of its account, the newest of its folders', async () => {
  const s = await startScreen({
    accounts: [
      { dir: `${ME}/.claude`, label: 'claude', email: 'a@x.dev', current: true, loggedIn: true },
      { dir: `${ME}/.claude-2`, label: '2', email: 'a@x.dev', current: false, loggedIn: true },
      { dir: `${ME}/.claude-b`, label: 'b', email: 'b@x.dev', current: false, loggedIn: true },
    ],
    limits: { [`${ME}/.claude`]: { at: 1, fiveHour: { pct: 90 } }, [`${ME}/.claude-2`]: { at: 2, fiveHour: { pct: 31, resetsAt: 5 }, sevenDay: { pct: 56 } } },
  });
  assert.match(s.html(), /Session<\/span><meter>31<\/meter><span>31%<\/span>[\s\S]*Week<\/span><meter>56<\/meter>[\s\S]*Session resets in 3h 56m/);
  assert.match(s.html(), /Its limits show once agents run under it/);
});

test('start: an alias is the tile\'s name, with the email under it', async () => {
  const s = await startScreen({ accounts: [{ dir: `${ME}/.claude-work`, label: 'work', email: 'work@example.com', current: true }], order: [], aliases: { 'work@example.com': 'Work' } });
  assert.match(s.html(), /<span class="acc-avatar" aria-hidden="true">W<\/span>\s*<span class="acc-name">Work<\/span>\s*<span class="acc-meta">work@example.com<\/span>/);
});

test('start: renaming writes the alias in the tile; Enter keeps it, an empty one takes it off', async () => {
  const s = await startScreen({ accounts: [{ dir: `${ME}/.claude`, label: 'claude', email: 'a@x.dev', current: false }] });
  s.view.actions['start-rename']!({ dataset: { key: 'a@x.dev' } });
  assert.match(s.html(), /class="acc-tile editing" data-key="a@x.dev"/);
  assert.match(s.html(), /<input class="input sm acc-alias" data-change="start-alias" data-key="a@x.dev" value="" placeholder="a"/);
  assert.doesNotMatch(s.html(), /draggable/, 'a tile being named is not dragged');
  assert.ok(s.aliasInput.focused);
  s.view.changes['start-alias']!({ dataset: { key: 'a@x.dev' }, value: '  Personal  ' });
  assert.match(s.html(), /<span class="acc-name">Personal<\/span>/);
  assert.doesNotMatch(s.html(), /acc-alias/);
  s.view.actions['start-rename']!({ dataset: { key: 'a@x.dev' } });
  assert.match(s.html(), /value="Personal"/);
  s.view.changes['start-alias']!({ dataset: { key: 'a@x.dev' }, value: '' });
  assert.match(s.html(), /<span class="acc-name">a@x.dev<\/span>/);
  assert.deepEqual(s.asked, [['setAccountAlias', { key: 'a@x.dev', alias: 'Personal' }], ['setAccountAlias', { key: 'a@x.dev', alias: '' }]]);
});

test('start: Esc leaves the alias as it was', async () => {
  const s = await startScreen({ accounts: [{ dir: `${ME}/.claude`, label: 'claude', email: 'a@x.dev', current: false }], order: [], aliases: { 'a@x.dev': 'Old' } });
  s.view.actions['start-rename']!({ dataset: { key: 'a@x.dev' } });
  s.fire('keydown', { target: new Element('a@x.dev'), key: 'Escape' });
  assert.match(s.html(), /<span class="acc-name">Old<\/span>/);
  assert.deepEqual(s.asked, []);
});

test('start: removing signs out of every folder of the account; its tile goes once the host did it', async () => {
  const accounts = [
    { dir: `${ME}/.claude`, label: 'claude', email: 'work@example.com', current: false, loggedIn: true },
    { dir: `${ME}/.claude-work`, label: 'work', email: 'work@example.com', current: true, loggedIn: true },
    { dir: `${ME}/.claude-b`, label: 'b', email: 'b@x.dev', current: false, loggedIn: true },
  ];
  const kept = await startScreen({ accounts, order: [], aliases: {}, answers: { removeAccount: { removed: false } } });
  await kept.view.actions['start-remove']!({ dataset: { key: 'work@example.com' } });
  assert.deepEqual(kept.asked, [['removeAccount', { dirs: [`${ME}/.claude`, `${ME}/.claude-work`] }]]);
  assert.deepEqual(kept.keys(), ['work@example.com', 'b@x.dev'], 'you said no: nothing changes');

  const s = await startScreen({ accounts, order: [], aliases: {}, answers: { removeAccount: { removed: true } } });
  const before = s.loads();
  s.hostHas({ accounts: [accounts[2]!] });
  await s.view.actions['start-remove']!({ dataset: { key: 'work@example.com' } });
  assert.equal(s.loads(), before + 1);
  assert.deepEqual(s.keys(), ['b@x.dev']);
});
