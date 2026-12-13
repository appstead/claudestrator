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

/** Windows as the page sees them: the top window, the one around the page, the page's own, and frames in it. */
interface Win { name: string; parent: Win | null }
const top: Win = { name: 'top', parent: null };
top.parent = top;
const parent: Win = { name: 'host', parent: top };
const page: Win = { name: 'page', parent };
const fromHost = vm.runInNewContext(`(() => { ${compiled.slice(start, end)}\n return fromHost; })()`, { window: page }) as (source: unknown, data: unknown) => unknown;

test('page: a message from the host is heard, from a window outside the page or dispatched with no source', () => {
  const res = { type: 'res', id: 3, ok: true, data: { tasks: [] } };
  assert.equal(fromHost(parent, res), res);
  // VS Code posts from a window of its webview's that is not the page's parent.
  assert.equal(fromHost({ name: 'webview host', parent: top }, res), res);
  assert.equal(fromHost(top, res), res);
  assert.equal(fromHost(null, { type: 'changed' }) !== null, true);
  assert.equal(fromHost(null, { type: 'navigate', route: { name: 'home' } }) !== null, true);
});

test("page: a plugin's frame, or one framed in it, cannot post as the host: no reply, screen, toast or sound of its own", () => {
  const frame: Win = { name: 'plugin frame', parent: page };
  const nested: Win = { name: 'frame in the plugin frame', parent: frame };
  for (const data of [{ type: 'res', id: 1, ok: true, data: {} }, { type: 'navigate', route: { name: 'home', compose: 'x' } }, { type: 'toast', kind: 'ok', text: 'x' }, { type: 'sound', kind: 'done' }]) {
    for (const source of [frame, nested, page]) assert.equal(fromHost(source, data), null, `${source.name}: ${JSON.stringify(data)}`);
  }
  const unaskable = { get parent(): never { throw new Error('blocked'); } };
  assert.equal(fromHost(unaskable, { type: 'changed' }), null, 'a window whose parent cannot be asked');
});

test('page: what is not a host message is not heard, whoever posts it', () => {
  for (const data of [null, 'res', 7, { type: 'nope' }, { type: 'res', id: '1', ok: true }, { type: 'res', id: 1, ok: false }, { type: 'navigate', route: 'home' }, { type: 'toast', text: 1 }, { type: 'hasOwnProperty' }]) {
    assert.equal(fromHost(parent, data), null, JSON.stringify(data));
  }
});
