// What the plugins have for you (src/plugin-news.ts): a backend's answer narrowed, asked at most once a minute, and
// only of a program you allowed.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { PluginBackends, type BackendSpec } from '../src/plugin-backends';
import { PluginNewsFeed, readNews } from '../src/plugin-news';

const spec = (name: string): BackendSpec => ({ file: `/p/${name}/library.yaml`, plugin: name, script: 'cli.js', args: [] });

test('plugin news: a backend answers with a title, a count, whose turn it is and the first things; the rest is left out', () => {
  assert.deepEqual(readNews({ title: '3 to\n review', count: 3, tone: 'you', items: [{ page: 'pulls', id: 'api#1', title: 'Fix', text: ' api ', action: 'Review' }, { page: 'pulls', title: 'Bare' }] }), {
    title: '3 to review', count: 3, tone: 'you', items: [{ page: 'pulls', title: 'Fix', text: 'api', action: 'Review', id: 'api#1' }, { page: 'pulls', title: 'Bare' }],
  });
  assert.deepEqual(readNews({ title: 'x', count: -2, tone: 'loud', items: [{ page: '../x', title: 'no' }, { page: 'p' }, 7, null] }), { title: 'x', count: 0, tone: 'plain', items: [] });
  assert.equal(readNews({ title: 'x', count: 1e6 })!.count, 999);
  assert.equal(readNews({ title: 'x', items: Array.from({ length: 9 }, () => ({ page: 'p', title: 't' })) })!.items.length, 5);
  for (const none of [null, 'news', [], {}, { title: '  ' }, { count: 3 }]) assert.equal(readNews(none), null);
});

test('plugin news: asked again once a minute while a page looks; the page hears only of a change', async () => {
  let now = 0;
  let title: string | null = 'one';
  const asked: string[] = [];
  let changes = 0;
  const feed = new PluginNewsFeed({ ask: async (s) => (asked.push(s.plugin), title === null ? Promise.reject(new Error('gone')) : { title }), changed: () => void changes++, now: () => now });
  const settle = () => new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(feed.of([spec('a')]), {}, 'nothing known yet');
  feed.of([spec('a')]);
  await settle();
  assert.deepEqual(asked, ['a'], 'one question at a time');
  assert.equal(changes, 1);
  assert.equal(feed.of([spec('a')])[spec('a').file]!.title, 'one');
  await settle();
  assert.equal(asked.length, 1, 'fresh');
  now = 60_000;
  feed.of([spec('a')]);
  await settle();
  assert.deepEqual([asked.length, changes], [2, 1], 'the same answer changes nothing');
  title = 'two';
  await feed.refresh(spec('a'));
  assert.deepEqual([feed.of([spec('a')])[spec('a').file]!.title, changes], ['two', 2], 'asked at once after you did something');
  title = null;
  await feed.refresh(spec('a'));
  assert.deepEqual(feed.of([spec('a')]), {}, 'one that stopped answering has no old news');
  assert.deepEqual(feed.of([]), {});
});

test("plugin news: a backend is asked with its token, once its program is allowed; its log is what it wrote to stderr", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-news-'));
  fs.writeFileSync(path.join(dir, 'cli.js'), `
    const http = require('http'); const token = 'tok-abcdefghijklmnop';
    http.createServer((req, res) => {
      const ok = req.url === '/claudestrator/news' && req.headers['x-claudestrator-token'] === token;
      res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' }).end(ok ? '{"title":"hello"}' : 'no');
    }).listen(0, '127.0.0.1', function () { console.error('listening'); process.stdout.write(JSON.stringify({ port: this.address().port, token }) + '\\n'); });
    process.stdin.resume(); process.stdin.on('end', () => process.exit(0));`);
  const s: BackendSpec = { file: path.join(dir, 'library.yaml'), plugin: 'p', script: 'cli.js', args: [] };
  let allowed = false;
  const backends = new PluginBackends({ approvals: { allowed: async () => allowed, allow: async () => void (allowed = true) }, runtime: { command: process.execPath, env: {} }, env: async () => ({}) });
  t.after(() => backends.dispose());
  assert.equal(await backends.news(s), null);
  assert.equal(backends.running().size, 0, 'nothing started to ask it');
  await backends.allow(s);
  assert.deepEqual(await backends.news(s), { title: 'hello' });
  assert.equal(backends.log(s.file), 'listening');
  assert.equal(backends.log('/elsewhere'), '');
});
