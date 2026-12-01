// The page's debounce (page/app.ts): the refresh that follows the host's changes runs after a quiet, and by a latest
// time even when the changes never pause. Its source is taken from the compiled page and run on its own.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const compiled = fs.readFileSync(path.join(__dirname, '..', 'page', 'app.js'), 'utf8');
const start = compiled.indexOf('const timers = new Map()');
const end = compiled.indexOf('// ---------- shell ----------');
assert.ok(start > 0 && end > start, 'the debounce is where the test looks for it');
const source = compiled.slice(start, end);

type Debounce = (key: string, fn: () => unknown, ms?: number) => void;

test('page: a debounced call runs after its quiet, and by one second after the first of an unbroken run', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const debounce = vm.runInNewContext(`(() => { ${source}\n return debounce; })()`, { setTimeout, clearTimeout, Date, Map, Math }) as Debounce;
  const ran: string[] = [];

  debounce('a', () => ran.push('a'), 150);
  t.mock.timers.tick(100);
  debounce('a', () => ran.push('a'), 150);
  t.mock.timers.tick(149);
  assert.equal(ran.length, 0, 'each call restarts the quiet');
  t.mock.timers.tick(1);
  assert.deepEqual(ran, ['a']);

  // Events every 100 ms, for ever: the refresh still comes, at the latest a second after the first.
  ran.length = 0;
  for (let i = 0; i < 9; i++) {
    debounce('b', () => ran.push('b'), 150);
    t.mock.timers.tick(100);
  }
  assert.equal(ran.length, 0, 'not yet');
  debounce('b', () => ran.push('b'), 150);
  t.mock.timers.tick(100);
  assert.deepEqual(ran, ['b'], 'once, one second in');

  // The wait starts over for what comes after it.
  debounce('b', () => ran.push('b'), 150);
  t.mock.timers.tick(150);
  assert.deepEqual(ran, ['b', 'b']);

  // Keys do not share a wait.
  debounce('c', () => ran.push('c'), 150);
  debounce('d', () => ran.push('d'), 150);
  t.mock.timers.tick(150);
  assert.deepEqual(ran.slice(2), ['c', 'd']);
});
