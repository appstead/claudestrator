// The tests run with a home folder of their own (helpers/home.ts): none writes under yours.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as os from 'os';

test('home: the tests run in a temporary home folder, not yours', () => {
  assert.ok(process.env.CS_REAL_HOME, 'helpers/home.js was loaded');
  assert.notEqual(os.homedir(), process.env.CS_REAL_HOME);
  assert.ok(os.homedir().includes('cs-test-home-'));
});
