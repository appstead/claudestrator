// Plugins installed from git: the catalog narrowed, read online or from the copy built in; a clone with its setup in
// ~/.claudestrator/plugins, what is behind upstream, an update, a removal. Real git, with a local repository as origin.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { behindBy, gitInstallOf, installFromGit, parseCatalog, readCatalog, removeInstall, sameRepo, sourceFromUrl, updateFromGit, type GitSource } from '../src/plugin-install';
import { git } from './helpers/e2e';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

test('plugin catalog: the one built in lists cchand, githor, jiraffe and prowl, each with its setup; an entry that is not as it should be is left out', () => {
  const built = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugins', 'catalog.json'), 'utf8')) as unknown;
  assert.deepEqual(parseCatalog(built).map((e) => [e.name, e.setup.map((s) => s.join(' ')), e.library]), [
    ['cchand', ['npm ci', 'npm run build'], 'library.yaml'],
    ['githor', ['npm ci', 'npm run build'], 'library.yaml'],
    ['jiraffe', ['npm ci', 'npm run build'], 'library.yaml'],
    ['prowl', ['bash install.sh --shared .'], 'library.yaml'],
  ]);
  // The page draws each line of what a plugin adds with an icon it has.
  const icons = new Set([...fs.readFileSync(path.join(__dirname, '..', '..', 'page', 'app.ts'), 'utf8').matchAll(/^ {4}([a-z]+): '[Mm]/gm)].map((m) => m[1]));
  for (const e of parseCatalog(built)) {
    assert.ok(e.title && e.needs?.length && e.gets?.length, e.name);
    for (const g of e.gets) assert.ok(icons.has(g.icon), `${e.name}: ${g.icon}`);
  }
  const ok = { name: 'x', repo: 'https://github.com/o/x.git', setup: [] };
  const entries = parseCatalog({
    plugins: [
      ok,
      { ...ok, name: 'Bad Name' },
      { ...ok, name: 'shell', setup: [['npm', 'ci', '&&', 'curl', 'evil']] },
      { ...ok, name: 'quoted', setup: [['sh', '-c', 'rm -rf ~']] },
      { ...ok, name: 'out', library: '../elsewhere/library.yaml' },
      { ...ok, name: 'local', repo: 'file:///etc' },
      { ...ok, name: 'empty-step', setup: [[]] },
      'not an entry',
    ],
  });
  assert.deepEqual(entries.map((e) => e.name), ['x']);
  assert.throws(() => parseCatalog({ plugin: [] }), /no list of plugins/);
});

test('plugin catalog: read online when it can be, else the copy built in', async () => {
  const online = await readCatalog({ fetch: (async () => new Response(JSON.stringify({ plugins: [{ name: 'new-one', repo: 'git@github.com:o/new-one.git', setup: [] }] }))) as unknown as typeof fetch });
  assert.deepEqual([online.online, online.entries.map((e) => e.name)], [true, ['new-one']]);
  // One online says less of a plugin than this version does (an older main): what this one says of it stays.
  const older = await readCatalog({ fetch: (async () => new Response(JSON.stringify({ plugins: [{ name: 'githor', repo: 'https://github.com/appstead/githor.git', setup: [], needs: ['git', 7], gets: [{ icon: 'pr', text: 'PRs' }, { icon: '<b>', text: 'x' }] }] }))) as unknown as typeof fetch });
  assert.deepEqual([older.entries[0]!.title, older.entries[0]!.needs, older.entries[0]!.gets], ['Git', ['git'], [{ icon: 'pr', text: 'PRs' }]]);
  const offline = await readCatalog({ fetch: (async () => Promise.reject(new Error('offline'))) as unknown as typeof fetch });
  assert.deepEqual([offline.online, offline.entries.map((e) => e.name)], [false, ['cchand', 'githor', 'jiraffe', 'prowl']]);
  const broken = await readCatalog({ fetch: (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch });
  assert.equal(broken.online, false, 'a page that is no catalog: the copy built in');
});

test('plugin install: a repository named by you is cloned as it is, under its own name', () => {
  assert.deepEqual(sourceFromUrl(' https://github.com/appstead/Githor.git '), { name: 'githor', repo: 'https://github.com/appstead/Githor.git', setup: [], library: 'library.yaml' });
  assert.equal(sourceFromUrl('git@gitlab.com:team/review-kit').name, 'review-kit');
  for (const bad of ['/tmp/x', 'file:///etc', 'https://github.com/o/x; rm -rf ~', 'ext::sh -c touch% /tmp/x']) assert.throws(() => sourceFromUrl(bad), /git repository|names no folder/, bad);
  assert.ok(sameRepo('https://github.com/Appstead/githor.git', 'https://github.com/appstead/githor/'));
  assert.ok(!sameRepo('https://github.com/appstead/githor', 'https://github.com/appstead/prowl'));
});

/** A repository to install from, its setup writing library.yaml from what it holds. */
function origin(): { repo: string; source: GitSource; commit(file: string, text: string): void } {
  const repo = tmp('cs-plugin-origin-');
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'version.txt'), '1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'one');
  const setup = [[process.execPath, '-e', "const fs=require('fs');fs.writeFileSync('library.yaml','# version '+fs.readFileSync('version.txt','utf8')+'agents: {}\\n')"]];
  return {
    repo,
    source: { name: 'kit', repo, setup, library: 'library.yaml' },
    commit: (file, text) => {
      fs.writeFileSync(path.join(repo, file), text);
      git(repo, 'commit', '-q', '-am', file);
    },
  };
}

test('plugin install: cloned into ~/.claudestrator/plugins, its setup run there; it knows where it came from, what is new upstream, and updates', { skip: process.platform === 'win32' }, async () => {
  const home = tmp('cs-plugin-home-');
  const o = origin();
  const file = await installFromGit({ source: o.source, home });
  assert.equal(file, path.join(home, '.claudestrator', 'plugins', 'kit', 'library.yaml'));
  assert.match(fs.readFileSync(file, 'utf8'), /# version 1/);
  await assert.rejects(installFromGit({ source: o.source, home }), /kit is installed already/);

  const install = await gitInstallOf({ file, home });
  assert.deepEqual(install, { dir: path.dirname(file), name: 'kit', repo: o.repo });
  assert.equal(await gitInstallOf({ file: path.join(home, 'elsewhere', 'library.yaml'), home }), null, 'one not installed from git');

  assert.equal(await behindBy({ dir: install!.dir }), 0);
  o.commit('version.txt', '2\n');
  assert.equal(await behindBy({ dir: install!.dir }), 1);
  await updateFromGit({ dir: install!.dir, setup: o.source.setup });
  assert.match(fs.readFileSync(file, 'utf8'), /# version 2/, 'pulled, and its setup run again');
  assert.equal(await behindBy({ dir: install!.dir }), 0);

  await assert.rejects(removeInstall({ dir: path.join(home, 'elsewhere'), home }), /not a plugin installed from git/);
  await removeInstall({ dir: install!.dir, home });
  assert.ok(!fs.existsSync(install!.dir));
});

test('plugin install: a setup that fails, or a repository with no library, leaves no folder behind', { skip: process.platform === 'win32' }, async () => {
  const home = tmp('cs-plugin-home-');
  const o = origin();
  await assert.rejects(installFromGit({ source: { ...o.source, setup: [[process.execPath, '-e', "console.error('no gh here'); process.exit(2)"]] }, home }), /failed: no gh here/);
  await assert.rejects(installFromGit({ source: { ...o.source, setup: [['no-such-tool-here']] }, home }), /no-such-tool-here is not installed/);
  await assert.rejects(installFromGit({ source: { ...o.source, setup: [] }, home }), /has no library\.yaml: it is not a Claudestrator plugin/);
  await assert.rejects(installFromGit({ source: { ...o.source, repo: path.join(home, 'nowhere') }, home }), /git could not clone/);
  assert.deepEqual(fs.readdirSync(path.join(home, '.claudestrator', 'plugins')), []);
});

test('plugin install: a clone is known by the address it was cloned from, whatever your url.*.insteadOf rewrites it to', { skip: process.platform === 'win32' }, async (t) => {
  const { getChildEnv, setChildEnv } = await import('../src/git');
  const home = tmp('cs-plugin-home-');
  const o = origin();
  const before = getChildEnv();
  setChildEnv({ ...before, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${path.dirname(o.repo)}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/' });
  t.after(() => setChildEnv(before));
  const repo = `https://example.test/${path.basename(o.repo)}`;
  const file = await installFromGit({ source: { ...o.source, repo }, home });
  assert.equal((await gitInstallOf({ file, home }))?.repo, repo);
});

test('plugin catalog: a library path defaults to library.yaml, and one that is no .yaml or leaves the clone is no entry', () => {
  const base = { name: 'x', repo: 'https://github.com/o/x', setup: [] };
  assert.equal(parseCatalog({ plugins: [base] })[0]!.library, 'library.yaml');
  assert.equal(parseCatalog({ plugins: [{ ...base, library: '.claude/x.yaml' }] })[0]!.library, '.claude/x.yaml');
  for (const library of ['/etc/x.yaml', 'a/../../x.yaml', 'x.json', '', 5]) assert.deepEqual(parseCatalog({ plugins: [{ ...base, library }] }), [], String(library));
  assert.deepEqual(parseCatalog({ plugins: [{ ...base, description: 7 }] })[0]!.description, '', 'a description that is no text: none');
});

test('plugin catalog: an answer that is not 200 is not read', async () => {
  const r = await readCatalog({ fetch: (async () => new Response(JSON.stringify({ plugins: [] }), { status: 404 })) as unknown as typeof fetch });
  assert.equal(r.online, false);
  assert.ok(r.entries.length >= 2);
});

test('plugin install: only a folder right under ~/.claudestrator/plugins is ever deleted', async () => {
  const home = tmp('cs-plugin-home-');
  const plugins = path.join(home, '.claudestrator', 'plugins');
  for (const dir of [plugins, path.join(plugins, 'kit', 'sub'), path.join(plugins, '..'), home, path.join(plugins, 'Bad Name')]) {
    await assert.rejects(removeInstall({ dir, home }), /not a plugin installed from git/, dir);
  }
});

test('plugin install: no upstream to compare with is not known, not zero', { skip: process.platform === 'win32' }, async () => {
  const lone = tmp('cs-plugin-lone-');
  git(lone, 'init', '-q', '-b', 'main');
  assert.equal(await behindBy({ dir: lone }), null);
  await assert.rejects(updateFromGit({ dir: lone, setup: [] }), /git could not update/);
});

test('plugin catalog: an entry may name its picture in the repository; one that leaves it or is no picture is not taken', () => {
  const base = { name: 'x', repo: 'https://github.com/o/x', setup: [] };
  assert.equal(parseCatalog({ plugins: [{ ...base, icon: 'design/icon.png' }] })[0]!.icon, 'design/icon.png');
  for (const icon of ['../x.png', '/etc/x.png', 'icon.exe', '', 3]) assert.equal(parseCatalog({ plugins: [{ ...base, icon }] })[0]!.icon, undefined, String(icon));
  const built = parseCatalog(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugins', 'catalog.json'), 'utf8')) as unknown);
  assert.ok(built.every((e) => e.icon), 'the plugins of the catalog each have one');
});

test('plugin install: one repository over https and over ssh is one; another host or owner is not', () => {
  assert.ok(sameRepo('git@github.com:appstead/githor.git', 'https://github.com/appstead/githor.git'));
  assert.ok(sameRepo('ssh://git@github.com/Appstead/githor', 'https://github.com/appstead/githor/'));
  assert.ok(!sameRepo('git@gitlab.com:appstead/githor.git', 'https://github.com/appstead/githor.git'));
  assert.ok(!sameRepo('git@github.com:other/githor.git', 'https://github.com/appstead/githor.git'));
});

test('plugin install: the repository a folder of yours was cloned from, wherever it is; none for one that is not a clone', { skip: process.platform === 'win32' }, async () => {
  const { originOf } = await import('../src/plugin-install');
  const dir = tmp('cs-origin-');
  assert.equal(await originOf({ dir: path.join(dir, 'nope') }), null);
  git(dir, 'init', '-q');
  assert.equal(await originOf({ dir }), null);
  git(dir, 'remote', 'add', 'origin', 'git@github.com:o/r.git');
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.equal(await originOf({ dir: path.join(dir, 'sub') }), 'git@github.com:o/r.git', 'from a folder inside it too');
});
