// A plugin's popup (core/plugin-details.ts): its README made Markdown the page renders, its pictures as data: URIs
// from GitHub's own hosts or its clone only, and what its repository says of it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { githubRepo, pluginDetails, pluginIcon, readmeParts, resolvePicture } from '../src/plugin-details';
import type { CatalogEntry } from '../src/plugin-install';
import { git } from './helpers/e2e';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

test('plugin details: a repository on GitHub by its owner and name, over https or ssh; one elsewhere is none', () => {
  assert.deepEqual(githubRepo('https://github.com/appstead/githor.git'), { owner: 'appstead', name: 'githor' });
  assert.deepEqual(githubRepo('git@github.com:appstead/prowl.git'), { owner: 'appstead', name: 'prowl' });
  assert.deepEqual(githubRepo('ssh://git@github.com/o/r.js'), { owner: 'o', name: 'r.js' });
  assert.equal(githubRepo('https://gitlab.com/o/r.git'), null);
  assert.equal(githubRepo('https://github.com/o'), null);
});

test("plugin details: a README's HTML pictures become Markdown ones, numbered once each; the rest of its HTML goes, code stays", () => {
  const { markdown, sources } = readmeParts(
    [
      '<p align="center"><img src="docs/art/banner.png" alt="the banner" width="100%"></p>',
      '<!-- a note <img src="hidden.png"> -->',
      '# githor<br>',
      '[![build](https://github.com/o/r/actions/badge.svg)](https://github.com/o/r/actions)',
      '![again](docs/art/banner.png) and ![shot](./shot.gif "a title")',
      '<details><summary>More</summary>text</details>',
      '```html',
      '<img src="in-code.png">',
      '```',
    ].join('\n')
  );
  assert.deepEqual(sources, ['docs/art/banner.png', 'https://github.com/o/r/actions/badge.svg', './shot.gif']);
  assert.match(markdown, /^!\[the banner\]\(cs-img:0\)/);
  assert.match(markdown, /# githor\n/);
  assert.match(markdown, /^!\[build\]\(cs-img:1\)$/m, 'a picture that links somewhere is the picture');
  assert.match(markdown, /!\[again\]\(cs-img:0\) and !\[shot\]\(cs-img:2\)/);
  assert.match(markdown, /Moretext/);
  assert.doesNotMatch(markdown, /hidden|<details|<summary|<p /);
  assert.match(markdown, /```html\n<img src="in-code.png">\n```/, 'a code block as written');
});

test('plugin details: at most eight pictures; the ones after are left out', () => {
  const { markdown, sources } = readmeParts(Array.from({ length: 10 }, (_, i) => `![p${i}](p${i}.png)`).join('\n\n'));
  assert.equal(sources.length, 8);
  assert.doesNotMatch(markdown, /p8|p9/);
});

test('plugin details: a picture is read from the clone or GitHub only: never from outside it, another host, or plain http', () => {
  const dir = { dir: '/home/me/.claudestrator/plugins/kit' };
  const raw = { raw: 'https://raw.githubusercontent.com/o/r/HEAD/' };
  assert.deepEqual(resolvePicture('docs/a.png', dir), { file: path.join(dir.dir, 'docs', 'a.png') });
  assert.deepEqual(resolvePicture('./docs/a.png?raw=true', raw), { url: 'https://raw.githubusercontent.com/o/r/HEAD/docs/a.png' });
  assert.deepEqual(resolvePicture('https://github.com/o/r/blob/main/docs/a.png', dir), { url: 'https://raw.githubusercontent.com/o/r/main/docs/a.png' });
  assert.deepEqual(resolvePicture('https://user-images.githubusercontent.com/1/x.png', raw), { url: 'https://user-images.githubusercontent.com/1/x.png' });
  for (const src of ['../outside.png', '/etc/x.png', 'docs/../../x.png', 'http://raw.githubusercontent.com/o/r/x.png', 'https://evil.test/x.png', 'https://img.shields.io/badge/x.svg', '//evil.test/x.png', 'file:///etc/passwd', 'data:image/png;base64,AA']) {
    assert.equal(resolvePicture(src, dir), null, src);
    assert.equal(resolvePicture(src, raw), null, src);
  }
});

const ENTRY: CatalogEntry = { name: 'githor', description: 'Git', repo: 'https://github.com/appstead/githor.git', setup: [], library: 'library.yaml', icon: 'docs/icon.png' };

/** GitHub as the fetches see it: its API, raw files, and a picture too large. */
function github(): { fetch: typeof globalThis.fetch; asked: string[] } {
  const asked: string[] = [];
  const files: Record<string, Response | (() => Response)> = {
    'https://api.github.com/repos/appstead/githor': () => Response.json({ pushed_at: '2026-12-13T18:09:23Z', license: { spdx_id: 'MIT' }, stargazers_count: 3 }),
    'https://raw.githubusercontent.com/appstead/githor/HEAD/README.md': () => new Response('# githor\n\n<img src="docs/banner.png" alt="banner">\n\n![big](docs/big.png) ![page](docs/page.png) ![logo](docs/logo.svg) ![gone](docs/gone.png) ![badge](https://img.shields.io/x.svg)'),
    'https://raw.githubusercontent.com/appstead/githor/HEAD/package.json': () => Response.json({ version: '1.4.0' }),
    'https://raw.githubusercontent.com/appstead/githor/HEAD/docs/banner.png': () => new Response(PNG, { headers: { 'content-type': 'image/png' } }),
    'https://raw.githubusercontent.com/appstead/githor/HEAD/docs/icon.png': () => new Response(PNG, { headers: { 'content-type': 'image/png' } }),
    'https://raw.githubusercontent.com/appstead/githor/HEAD/docs/big.png': () => new Response(PNG, { headers: { 'content-type': 'image/png', 'content-length': String(4 * 1024 * 1024) } }),
    'https://raw.githubusercontent.com/appstead/githor/HEAD/docs/page.png': () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    'https://raw.githubusercontent.com/appstead/githor/HEAD/docs/logo.svg': () => new Response('<svg/>', { headers: { 'content-type': 'text/plain; charset=utf-8' } }),
  };
  const fetch = (async (url: string | URL) => {
    const u = String(url);
    asked.push(u);
    const f = files[u];
    return f ? (typeof f === 'function' ? f() : f) : new Response('Not Found', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, asked };
}

test('plugin details: not installed, read from GitHub: its facts, its README with the pictures it may show, and its picture', async () => {
  const { fetch, asked } = github();
  const d = await pluginDetails({ entry: ENTRY, fetch, home: tmp('cs-details-home-') });
  assert.equal(d.web, 'https://github.com/appstead/githor');
  assert.equal(d.publisher, 'appstead');
  assert.deepEqual([d.version, d.updated, d.license, d.stars], ['1.4.0', '2026-12-13T18:09:23Z', 'MIT', 3]);
  assert.match(d.readme ?? '', /# githor\n\n!\[banner\]\(cs-img:0\)\n\n!\[big\]\(cs-img:1\) !\[page\]\(cs-img:2\) !\[logo\]\(cs-img:3\) !\[gone\]\(cs-img:4\) !\[badge\]\(cs-img:5\)/);
  const png = `data:image/png;base64,${PNG.toString('base64')}`;
  assert.deepEqual(d.images, [png, '', '', `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`, '', ''], 'too large, not a picture, not found, and from elsewhere: none');
  assert.equal(d.icon, png);
  assert.ok(!asked.some((u) => u.includes('shields.io')), 'nothing fetched from another host');
});

test('plugin details: GitHub out of reach, the popup has what the catalog says and nothing else', async () => {
  const fetch = (async () => Promise.reject(new Error('offline'))) as unknown as typeof globalThis.fetch;
  const d = await pluginDetails({ entry: ENTRY, fetch, home: tmp('cs-details-home-') });
  assert.deepEqual([d.readme, d.images, d.version, d.updated, d.license, d.stars, d.icon], [null, [], null, null, null, null, null]);
  assert.equal(d.web, 'https://github.com/appstead/githor', 'its page, to open outside');
  const elsewhere = await pluginDetails({ entry: { ...ENTRY, repo: 'https://gitlab.com/o/x.git' }, fetch, home: tmp('cs-details-home-') });
  assert.deepEqual([elsewhere.web, elsewhere.publisher, elsewhere.readme], [null, null, null]);
});

test('plugin details: installed, read from its clone: its README and pictures from disk, its version and last commit', { skip: process.platform === 'win32' }, async () => {
  const origin = tmp('cs-details-origin-');
  git(origin, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(origin, 'docs'));
  fs.writeFileSync(path.join(origin, 'docs', 'icon.png'), PNG);
  fs.writeFileSync(path.join(origin, 'Readme.md'), '# kit\n\n![shot](docs/icon.png) ![out](../../secret.png)\n');
  fs.writeFileSync(path.join(origin, 'package.json'), '{ "version": "0.3.1" }');
  fs.writeFileSync(path.join(origin, 'library.yaml'), 'agents: {}\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'one');
  const home = tmp('cs-details-home-');
  const plugins = path.join(home, '.claudestrator', 'plugins');
  fs.mkdirSync(plugins, { recursive: true });
  git(plugins, 'clone', '-q', origin, 'kit');
  const asked: string[] = [];
  const fetch = (async (url: string | URL) => (asked.push(String(url)), new Response('', { status: 404 }))) as unknown as typeof globalThis.fetch;
  const entry: CatalogEntry = { name: 'kit', description: '', repo: origin, setup: [], library: 'library.yaml', icon: 'docs/icon.png' };
  const d = await pluginDetails({ entry, fetch, home });
  const png = `data:image/png;base64,${PNG.toString('base64')}`;
  assert.equal(d.readme, '# kit\n\n![shot](cs-img:0) ![out](cs-img:1)');
  assert.deepEqual(d.images, [png, ''], 'one outside the clone is not read');
  assert.equal(d.version, '0.3.1');
  assert.match(d.updated ?? '', /^\d{4}-\d\d-\d\dT/);
  assert.equal(d.icon, png);
  assert.deepEqual(asked, [], 'nothing fetched: not on GitHub, and installed');
  assert.equal(await pluginIcon({ entry: { ...entry, icon: undefined as unknown as string }, fetch, home }), null, 'none named: none');
});
