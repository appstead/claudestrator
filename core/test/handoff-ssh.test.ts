// What a machine reached over ssh answers, read as what it is: from outside, so anything odd is no answer.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { parseImportResult } from '../src/handoff-ssh';

const ID = 'a'.repeat(32);

test('handoff ssh: the answers of a receiving machine are read, and what is not one is no answer', () => {
  assert.deepEqual(parseImportResult(JSON.stringify({ ok: true, taskId: 'T-1', handoffId: ID, already: false })), { ok: true, taskId: 'T-1', handoffId: ID, already: false });
  assert.deepEqual(parseImportResult(`noise\n${JSON.stringify({ ok: false, blocks: [{ code: 'base_missing', repo: 'api', message: 'm' }, { code: 'claude_missing', message: 'n' }] })}\n`), { ok: false, blocks: [{ code: 'base_missing', repo: 'api', message: 'm' }, { code: 'claude_missing', message: 'n' }] });
  for (const bad of ['', 'not json', '[]', 'null', '{"ok":true}', '{"ok":true,"taskId":1,"handoffId":"x","already":false}', '{"ok":false}', '{"ok":false,"blocks":[]}', '{"ok":false,"blocks":[{"code":"made_up","message":"m"}]}', '{"ok":false,"blocks":[{"code":"secrets","message":1}]}', '{"ok":false,"blocks":[{"code":"secrets","message":"m","repo":2}]}']) {
    assert.equal(parseImportResult(bad), null, bad);
  }
});
