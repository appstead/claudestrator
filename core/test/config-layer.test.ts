// The project's config.yaml read once and checked: a file with errors is never handed on as a layer, so what builds on
// it says the errors instead of failing on a repo or an agent of null.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';
import * as backups from '../src/backup';
import * as libraries from '../src/library';

const BROKEN = ['repos:\n  api:\n', 'agents: {x: null}\ninstructions: {i: {text: x}}\n'];

function project(text: string): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-layer-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), text);
  return ws;
}

test('config: the project layer is read as it is, and is a layer only once it validates', async () => {
  const ws = project('repos:\n  api:\n');
  const read = await config.readProjectLayer(ws);
  assert.deepEqual(read, { raw: { repos: { api: null } }, layer: null, issues: ['repos.api: expected an object, got null'] });
  const bad = await config.readProjectLayer(project('repos: [\n'));
  assert.equal(bad.raw, null);
  assert.equal(bad.layer, null);
  assert.equal(bad.issues.length, 1, 'a file that does not parse says why');
  const none = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-layer-none-')));
  assert.deepEqual(await config.readProjectLayer(none), { raw: {}, layer: {}, issues: [] }, 'no file: the empty layer');
  assert.deepEqual(await config.validProjectLayer(project('limits: {reviewRounds: 3}\n')), { limits: { reviewRounds: 3 } });
});

test('config: removing an entry, a backup and a move to a library say the config has errors, not a type error', async () => {
  for (const text of BROKEN) {
    const ws = project(text);
    const errors = /config\.yaml has errors; fix them first: (repos\.api|agents\.x): expected an object, got null/;
    await assert.rejects(() => config.removeEntry({ workspace: ws, section: 'instructions', id: 'i' }), errors, text);
    await assert.rejects(() => backups.createBackup({ workspace: ws, now: new Date() }), errors, text);
    const lib = path.join(ws, 'lib');
    fs.mkdirSync(lib);
    fs.writeFileSync(path.join(lib, 'library.yaml'), 'agents: {}\n');
    fs.appendFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'libraries: [../lib]\n');
    await assert.rejects(() => libraries.moveToLibrary({ workspace: ws, library: path.join(lib, 'library.yaml'), agents: ['x'] }), errors, text);
  }
});
