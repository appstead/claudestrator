// Whether Claude Code is signed in, as `claude auth status` says it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { claudeSignedIn, parseAuthStatus } from '../src/claude-auth';

test('claude auth: only a status that says loggedIn is signed in', () => {
  assert.equal(parseAuthStatus('{"loggedIn":true,"authMethod":"claude.ai"}'), true);
  for (const bad of ['{"loggedIn":false}', '{"loggedIn":"true"}', '{}', '[]', 'null', 'Not logged in', '']) assert.equal(parseAuthStatus(bad), false, bad);
});

test('claude auth: the command is asked, and one that fails, or is not there, is not signed in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-auth-'));
  const script = (name: string, body: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  assert.equal(await claudeSignedIn(script('in', 'test "$1 $2" = "auth status" && echo \'{"loggedIn":true}\'')), true);
  assert.equal(await claudeSignedIn(script('out', 'echo \'{"loggedIn":false}\'; exit 1')), false);
  assert.equal(await claudeSignedIn(script('slow', 'sleep 5'), 200), false);
  assert.equal(await claudeSignedIn(path.join(dir, 'missing')), false);
});
