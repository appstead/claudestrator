// The tests run with a home folder of their own (helpers/home.ts): none writes under yours.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

test('home: the tests run in a temporary home folder, not yours', () => {
  assert.ok(process.env.CS_REAL_HOME, 'helpers/home.js was loaded');
  assert.notEqual(os.homedir(), process.env.CS_REAL_HOME);
  assert.ok(os.homedir().includes('cs-test-home-'));
});

test('home: the temporary home folder goes when the process that made it ends', () => {
  const env = { ...process.env };
  delete env.CS_REAL_HOME;
  const r = spawnSync(process.execPath, ['--import', path.join(__dirname, 'helpers', 'home.js'), '-e', "require('fs').writeFileSync(require('path').join(require('os').homedir(), 'x'), ''); process.stdout.write(require('os').homedir())"], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('cs-test-home-'), r.stdout);
  assert.ok(!fs.existsSync(r.stdout), 'removed with what was written in it');
});
