// The credential files no config may name as instructions, found by their path on every platform.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';

import { secretPath } from '../src/config-resolve';

test('config: the credential files are found on Windows, by any case, and on macOS and Linux', () => {
  const win = (abs: string) => secretPath({ abs, home: 'C:\\Users\\me', paths: path.win32 });
  assert.equal(win('C:\\Users\\me\\.ssh\\id_rsa'), true);
  assert.equal(win('C:\\Users\\me\\.claude\\.credentials.json'), true);
  assert.equal(win('C:\\Users\\me\\.claude-work\\.credentials.json'), true, '~/.claude*');
  assert.equal(win('c:\\users\\ME\\.SSH\\id_rsa'), true, 'the same file to Windows');
  assert.equal(win('C:\\Users\\me\\.sshkeys\\x'), false);
  assert.equal(win('C:\\Users\\me\\project\\prompts\\a.md'), false);
  const posix = (abs: string) => secretPath({ abs, home: '/Users/me', paths: path.posix });
  assert.equal(posix('/Users/me/.ssh/id_rsa'), true);
  assert.equal(posix('/Users/me/.SSH/id_rsa'), true, 'the same file to macOS');
  assert.equal(posix('/Users/me/.claude/.credentials.json'), true);
  assert.equal(posix('/Users/me/work/.ssh-notes.md'), false);
});
