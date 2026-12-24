// What the page offers for a task that travels between machines: the phone's menu of a task (page/app.ts,
// taskActions: Return to the machine it came from, Delete) and the laptop's list of another machine's tasks
// (page/home.ts, machinesHtml: Bring here, and the machine one was offered to). Each is taken from the compiled page.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const page = (file: string): string => fs.readFileSync(path.join(__dirname, '..', 'page', file), 'utf8');
function slice(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start > 0 && end > start, `${from} is where the test looks for it`);
  return source.slice(start, end);
}

const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const icon = (name: string): string => `<i data-icon="${name}"></i>`;
const actions = (html: string): string[] => [...html.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]!);

const menu = vm.runInNewContext(`(() => { ${slice(page('app.js'), 'function taskActions', 'function treeSection')}\n return taskActions; })()`, { esc, icon, PHONE: true }) as (t: object) => string;
const card = (key: string, over: object = {}) => ({ taskId: 'CP-1', title: 'Bets <cap>', status: { key, resumable: key === 'stopped' }, ...over });

test('phone menu: a task that came from another machine can be returned to it, unless finished or handed on; every task can be deleted', () => {
  const back = menu(card('stopped', { cameFrom: 'dev.local' }));
  assert.deepEqual(actions(back), ['eff-menu', 'open-task', 'tree-run', 'tree-return', 'tree-delete']);
  assert.match(back, /data-action="tree-return" data-id="CP-1" data-to="dev.local">.*Return to dev.local/);
  assert.match(back, /aria-label="What to do with Bets &lt;cap&gt;"/);
  assert.deepEqual(actions(menu(card('running', { cameFrom: 'dev.local' }))), ['eff-menu', 'open-task', 'stop', 'tree-return', 'tree-delete'], 'one that runs is stopped by the return');
  for (const key of ['done', 'handed', 'corrupt']) assert.ok(!actions(menu(card(key, { cameFrom: 'dev.local' }))).includes('tree-return'), key);
  assert.deepEqual(actions(menu(card('stopped'))), ['eff-menu', 'open-task', 'tree-run', 'tree-delete'], 'begun here: nowhere to return it');
});

test('phone menu: a task offered to a machine says it waits for that machine, and is neither run nor returned again meanwhile', () => {
  const waits = menu(card('stopped', { cameFrom: 'dev.local', handingTo: 'dev.local' }));
  assert.match(waits, /<div class="menu-note muted small">.*Waits for dev.local to take it<\/div>/);
  assert.deepEqual(actions(waits), ['eff-menu', 'open-task', 'tree-delete']);
});

const machinesHtml = vm.runInNewContext(`(() => { ${slice(page('home.js'), 'const MACHINE_TONE', 'const COUNT_WORDS')}\n return machinesHtml; })()`, { esc, icon, clock: (s: string) => s, ago: () => 'now' }) as (m: object[] | null) => string;
const line = (taskId: string, state: string, over: object = {}) => ({ taskId, title: taskId, status: state, state, updatedAt: '', checkpoint: null, offeredTo: null, ...over });

test('other machines: each task not finished can be brought here; one offered to a machine says to which, and is not resumed there', () => {
  const html = machinesHtml([
    { name: 'oracle', state: 'connected', error: null, retryAt: null, tasks: [line('T-R', 'running'), line('T-S', 'stopped'), line('T-O', 'stopped', { offeredTo: 'dev.local' }), line('T-D', 'done')] },
  ]);
  const of = (id: string): string[] => {
    const card = html.split('<div class="machine-task card">').find((c) => c.includes(`<b class="grow">${id} ·`)) ?? '';
    return actions(card);
  };
  assert.deepEqual(of('T-R'), ['machine-stop', 'machine-take']);
  assert.deepEqual(of('T-S'), ['machine-resume', 'machine-take']);
  assert.deepEqual(of('T-O'), ['machine-take'], 'offered: it is not resumed there; Bring here takes it now');
  assert.deepEqual(of('T-D'), []);
  assert.match(html, /<span class="badge tone-accent" title="It comes to dev.local as soon as Claudestrator there reaches oracle">to dev.local<\/span>/);
  assert.match(html, /data-action="machine-take" data-machine="oracle" data-task="T-S"/);
});

test("phone dialog: Delete and Return are asked in Telegram's own dialog; a yes goes with confirmed, a no is not sent", async () => {
  const shown: string[] = [];
  const answered: [number, string][] = [];
  let yes = true;
  const tg = { showConfirm: (text: string, done: (ok: boolean) => void) => (shown.push(text), done(yes)) };
  const source = slice(page('telegram.js'), 'let publishing', 'const send =');
  const confirmed = vm.runInNewContext(`(() => { ${source}\n return confirmed; })()`, { tg, answer: (id: number, why: string) => void answered.push([id, why]) }) as (m: unknown) => Promise<unknown>;
  const req = (id: number, method: string) => ({ type: 'req', id, method, params: { taskId: 'CP-1' } });

  assert.deepEqual(JSON.parse(JSON.stringify(await confirmed(req(1, 'deleteTask')))), { ...req(1, 'deleteTask'), params: { taskId: 'CP-1', confirmed: true } });
  assert.match(shown[0]!, /^Delete task CP-1\? .*This cannot be undone\.$/);
  assert.deepEqual(JSON.parse(JSON.stringify(await confirmed(req(2, 'offerTask')))), { ...req(2, 'offerTask'), params: { taskId: 'CP-1', confirmed: true } });
  assert.equal(shown[1], 'Stop task CP-1 here and return it to the machine it came from?');
  yes = false;
  assert.equal(await confirmed(req(3, 'deleteTask')), null);
  assert.deepEqual(answered, [[3, 'Not sent']]);
  assert.deepEqual(await confirmed(req(4, 'overview')), req(4, 'overview'), 'what sends nothing out is not asked');
  assert.equal(shown.length, 3);
});
