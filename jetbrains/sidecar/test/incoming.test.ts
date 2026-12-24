import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { parseIncoming } from '../src/incoming';

test('a line that is not an object with a string type is dropped, not thrown on', () => {
  for (const line of ['null', '42', '"shutdown"', '[]', '{}', '{"type":3}', '{"type":"nope"}', 'not json', '{"type":"call"}']) {
    assert.equal(parseIncoming(line), null, line);
  }
});

test('messages of the protocol are narrowed field by field', () => {
  assert.deepEqual(parseIncoming('{"type":"shutdown"}'), { type: 'shutdown' });
  assert.deepEqual(parseIncoming('{"type":"call","id":4,"method":"stopTask","params":{"taskId":"t"},"extra":1}'), {
    type: 'call',
    id: 4,
    method: 'stopTask',
    params: { taskId: 't' },
  });
  assert.deepEqual(parseIncoming('{"type":"call","id":4,"method":"refresh","params":[]}'), { type: 'call', id: 4, method: 'refresh' });
  assert.deepEqual(parseIncoming('{"type":"res","id":1,"ok":false,"error":"x"}'), { type: 'res', id: 1, ok: false, error: 'x' });
  assert.deepEqual(parseIncoming('{"type":"terminalClosed","id":2,"code":1}'), { type: 'terminalClosed', id: 2, code: 1 });
  assert.deepEqual(parseIncoming('{"type":"dashboard","route":{"name":"home"},"reveal":false}'), { type: 'dashboard', route: { name: 'home' }, reveal: false });
  assert.deepEqual(parseIncoming('{"type":"taskList","shown":false}'), { type: 'taskList', shown: false });
  assert.deepEqual(parseIncoming('{"type":"dashboardShown","shown":false}'), { type: 'dashboardShown', shown: false });
  assert.equal(parseIncoming('{"type":"taskList","shown":"no"}'), null, 'only a yes or no says whether the list shows');
  assert.deepEqual(parseIncoming('{"type":"dashboard","route":"home"}'), { type: 'dashboard' });
});

test('init needs its folders, settings and paths', () => {
  const ok = '{"type":"init","workspaceFolders":["/w"],"settings":{},"storageDir":"/s","globalStorageDir":"/g","extensionDir":"/e","version":"1"}';
  assert.equal(parseIncoming(ok)?.type, 'init');
  assert.equal((parseIncoming(ok) as { firstTerminal: number }).firstTerminal, 1, 'none said: from 1');
  assert.equal((parseIncoming(`${ok.slice(0, -1)},"firstTerminal":300001}`) as { firstTerminal: number }).firstTerminal, 300001);
  assert.equal(parseIncoming('{"type":"init","workspaceFolders":["/w"],"settings":{},"storageDir":"/s","extensionDir":"/e","version":"1"}'), null, 'no global folder');
  assert.equal(parseIncoming('{"type":"init","workspaceFolders":[1],"settings":{},"storageDir":"/s","globalStorageDir":"/g","extensionDir":"/e","version":"1"}'), null);
  assert.equal(parseIncoming('{"type":"init","workspaceFolders":[],"settings":null,"storageDir":"/s","globalStorageDir":"/g","extensionDir":"/e","version":"1"}'), null);
});
