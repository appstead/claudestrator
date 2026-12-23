// The tabs of tasks over the dashboard's screens (page/app.ts): which tasks get one by themselves, taken from the compiled
// page, and that the strip has a place of its own on it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const PAGE = path.join(__dirname, '..', 'page');
const read = (file: string): string => fs.readFileSync(path.join(PAGE, file), 'utf8');

type Tasks = { root: string; tasks: object[] };
type Started = (before: Tasks | null, now: Tasks) => string[];

function startedSince(PHONE = false): Started {
  const app = read('app.js');
  const start = app.indexOf('const LOADED_AT');
  const end = app.indexOf('function tabIds', start);
  assert.ok(start > 0 && end > start, 'startedSince is where the test looks for it');
  const fn = vm.runInNewContext(`(() => { ${app.slice(start, end)}\n return startedSince; })()`, { PHONE }) as Started;
  return (before, now) => [...fn(before, now)];
}

const LATER = new Date(Date.now() + 60_000).toISOString();
const task = (taskId: string, key: string, over: object = {}) => ({ taskId, phase: 'agents', createdAt: LATER, status: { key, group: key === 'done' ? 'done' : 'running' }, ...over });
const ws = (...tasks: object[]): Tasks => ({ root: '/ws', tasks });

test('task tabs: a task that starts gets a tab, a new one or a sub-task you start; one that only goes on gets none', () => {
  const started = startedSince();
  const waiting = task('B', 'ready', { phase: 'intake' });
  assert.deepEqual(started(ws(), ws(task('A', 'running'), waiting)), ['A'], 'the sub-task has not started');
  assert.deepEqual(started(ws(waiting), ws(task('B', 'running'))), ['B']);
  assert.deepEqual(started(ws(task('A', 'waiting')), ws(task('A', 'running'))), [], 'answered: a tab you closed stays closed');
  assert.deepEqual(started(ws(), ws(task('A', 'done'))), []);
});

test('task tabs: tasks from before the page loaded, of another folder, or on the phone get none by themselves', () => {
  const running = task('A', 'running');
  assert.deepEqual(startedSince()(null, ws(running)), []);
  assert.deepEqual(startedSince()({ root: '/other', tasks: [] }, ws(running)), []);
  assert.deepEqual(startedSince()(ws(), ws(task('A', 'running', { createdAt: '2026-01-01T00:00:00Z' }))), []);
  assert.deepEqual(startedSince(true)(ws(), ws(running)), []);
});

test("page: a screen's regions are not named as the shell's, or it would draw over them", () => {
  const regions = (js: string): string[] => [...js.matchAll(/data-region="([a-z-]+)"/g)].map((m) => m[1]!);
  const shell = new Set(regions(read('app.js')));
  for (const file of fs.readdirSync(PAGE).filter((f) => f.endsWith('.js') && f !== 'app.js')) assert.deepEqual(regions(read(file)).filter((r) => shell.has(r)), [], file);
});
