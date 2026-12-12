// What the page hears as its host's: page/app.ts fromHost, taken from the compiled page and run on its own.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const compiled = fs.readFileSync(path.join(__dirname, '..', 'page', 'app.js'), 'utf8');
const start = compiled.indexOf('function fromHost');
const end = compiled.indexOf('// (end of fromHost)');
assert.ok(start > 0 && end > start, 'fromHost is where the test looks for it');

const parent = { name: 'host' };
const fromHost = vm.runInNewContext(`(() => { ${compiled.slice(start, end)}\n return fromHost; })()`, { window: { parent } }) as (source: unknown, data: unknown) => unknown;

test('page: a message from the host is heard, from the window around the page or dispatched with no source', () => {
  const res = { type: 'res', id: 3, ok: true, data: { tasks: [] } };
  assert.equal(fromHost(parent, res), res);
  assert.equal(fromHost(null, { type: 'changed' }) !== null, true);
  assert.equal(fromHost(null, { type: 'navigate', route: { name: 'home' } }) !== null, true);
});

test("page: a plugin's frame cannot post as the host: no reply, screen, toast or sound of its own", () => {
  const frame = { name: 'plugin frame' };
  for (const data of [{ type: 'res', id: 1, ok: true, data: {} }, { type: 'navigate', route: { name: 'home', compose: 'x' } }, { type: 'toast', kind: 'ok', text: 'x' }, { type: 'sound', kind: 'done' }]) {
    assert.equal(fromHost(frame, data), null, JSON.stringify(data));
  }
});

test('page: what is not a host message is not heard, whoever posts it', () => {
  for (const data of [null, 'res', 7, { type: 'nope' }, { type: 'res', id: '1', ok: true }, { type: 'res', id: 1, ok: false }, { type: 'navigate', route: 'home' }, { type: 'toast', text: 1 }, { type: 'hasOwnProperty' }]) {
    assert.equal(fromHost(parent, data), null, JSON.stringify(data));
  }
});
