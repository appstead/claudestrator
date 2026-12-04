// A dashboard edit of the project's config is approved for what it wrote, and for nothing else the file says: also when
// the file had an error that the edit fixed, which used to approve everything it loosened.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';

function project(text: string): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-approve-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), text);
  return ws;
}

async function sandbox(workspace: string): Promise<boolean> {
  const r = await config.loadConfig({ workspace });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.errors));
  return r.config.policy.sandbox;
}

test('approval: an edit that fixes a config with an error approves nothing the file already said', async () => {
  const ws = project('policy: {sandbox: false}\nlimits: {reviewRounds: 99}\n');
  assert.match((await config.pendingProjectApproval({ workspace: ws })).join('\n'), /turns the sandbox off/, 'said before the error is fixed');
  await config.setProjectValue({ workspace: ws, keyPath: ['limits', 'reviewRounds'], value: 3 });
  assert.equal(await sandbox(ws), true, 'the sandbox stays on');
  assert.match((await config.pendingProjectApproval({ workspace: ws })).join('\n'), /turns the sandbox off/);
});

test('approval: an edit of one setting leaves another unapproved one waiting, in a config without errors too', async () => {
  const ws = project('policy: {sandbox: false}\nlimits: {reviewRounds: 5}\n');
  await config.setProjectValue({ workspace: ws, keyPath: ['limits', 'reviewRounds'], value: 3 });
  assert.equal(await sandbox(ws), true);
  assert.deepEqual((await config.pendingProjectApproval({ workspace: ws })).filter((l) => /sandbox/.test(l)).length, 1);
});

test('approval: what the edit itself writes is yours: the Safety switch turns the sandbox off, a raised limit applies', async () => {
  const ws = project('limits: {reviewRounds: 99}\n');
  await config.setProjectValue({ workspace: ws, keyPath: ['limits', 'reviewRounds'], value: 5 });
  await config.setProjectValue({ workspace: ws, keyPath: ['policy', 'sandbox'], value: false });
  assert.equal(await sandbox(ws), false);
  const r = await config.loadConfig({ workspace: ws });
  assert.ok(r.ok);
  assert.equal(r.config.limits.reviewRounds, 5, 'the limit the edit raised');
  assert.deepEqual(await config.pendingProjectApproval({ workspace: ws }), []);
});

test('approval: a library the edit lists is approved with it; one the file listed already is not', async () => {
  const lib = (name: string) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cs-approve-${name}-`)));
    fs.writeFileSync(path.join(dir, 'library.yaml'), `agents:\n  ${name}: {sandbox: false, description: x, instructions: x}\n`);
    return dir;
  };
  const listed = lib('old');
  const added = lib('new');
  const ws = project(`libraries: [${JSON.stringify(listed)}]\nlimits: {reviewRounds: 99}\n`);
  await config.setProjectValue({ workspace: ws, keyPath: ['limits', 'reviewRounds'], value: 3 });
  await config.setProjectValue({ workspace: ws, keyPath: ['libraries'], value: [listed, added] });
  const pending = (await config.pendingProjectApproval({ workspace: ws })).join('\n');
  assert.match(pending, /old agent's commands outside the sandbox/, 'listed before the edits: still waits');
  assert.doesNotMatch(pending, /new agent/, 'listed by the edit: approved');
});

test('approval: when what the file loosened before cannot be told, an edit approves nothing, not even what it wrote', async () => {
  const ws = project('policy: {sandbox: false, network: 5}\n');
  await config.setProjectValue({ workspace: ws, keyPath: ['policy', 'network'], value: ['example.com'] });
  assert.equal(await sandbox(ws), true);
  const pending = (await config.pendingProjectApproval({ workspace: ws })).join('\n');
  assert.match(pending, /turns the sandbox off/);
  assert.match(pending, /reach example\.com/);
});
