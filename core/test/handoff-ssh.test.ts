// What a machine reached over ssh answers, read as what it is: from outside, so anything odd is no answer.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { parseImportResult, tarOf } from '../src/handoff-ssh';

const ID = 'a'.repeat(32);

test('handoff ssh: the answers of a receiving machine are read, and what is not one is no answer', () => {
  assert.deepEqual(parseImportResult(JSON.stringify({ ok: true, taskId: 'T-1', handoffId: ID, already: false })), { ok: true, taskId: 'T-1', handoffId: ID, already: false });
  assert.deepEqual(parseImportResult(`noise\n${JSON.stringify({ ok: false, blocks: [{ code: 'base_missing', repo: 'api', message: 'm' }, { code: 'claude_missing', message: 'n' }] })}\n`), { ok: false, blocks: [{ code: 'base_missing', repo: 'api', message: 'm' }, { code: 'claude_missing', message: 'n' }] });
  for (const bad of ['', 'not json', '[]', 'null', '{"ok":true}', '{"ok":true,"taskId":1,"handoffId":"x","already":false}', '{"ok":false}', '{"ok":false,"blocks":[]}', '{"ok":false,"blocks":[{"code":"made_up","message":"m"}]}', '{"ok":false,"blocks":[{"code":"secrets","message":1}]}', '{"ok":false,"blocks":[{"code":"secrets","message":"m","repo":2}]}']) {
    assert.equal(parseImportResult(bad), null, bad);
  }
});

test('handoff ssh: the tar of an archive holds the files of the folder, and ends cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tar-'));
  fs.mkdirSync(path.join(dir, 'repos'));
  fs.writeFileSync(path.join(dir, 'handoff.json'), '{}');
  fs.writeFileSync(path.join(dir, 'repos', 'api.bundle'), 'x');
  const { stream, done } = tarOf(dir);
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  await done;
  const listed = spawnSync('tar', ['-t'], { input: Buffer.concat(chunks), encoding: 'utf8' }).stdout.split('\n').filter((l) => l !== '' && !l.endsWith('/')).map((l) => l.replace(/^\.\//, '')).sort();
  assert.deepEqual(listed, ['handoff.json', 'repos/api.bundle']);
});
