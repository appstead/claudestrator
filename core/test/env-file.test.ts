// The env file of a machine nobody sits at: which lines are taken, and that what the shell has already wins.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { applyEnvFile, envFile, parseEnvFile } from '../src/env-file';

test('env file: names of the tools are taken, bare or quoted, and the rest is said and left', () => {
  const r = parseEnvFile(['# keys', '', 'ATLASSIAN_SITE=acme.atlassian.net', 'export BITBUCKET_API_TOKEN="a b#c"', "GH_TOKEN='x'", 'PATH=/evil', 'LD_PRELOAD=/x.so', 'nonsense', 'ATLASSIAN_API_TOKEN=  spaced  '].join('\n'));
  assert.deepEqual(r.vars, { ATLASSIAN_SITE: 'acme.atlassian.net', BITBUCKET_API_TOKEN: 'a b#c', GH_TOKEN: 'x', ATLASSIAN_API_TOKEN: 'spaced' });
  assert.deepEqual(r.skipped, ['line 6: PATH is not a name of a tool Claudestrator reads', 'line 7: LD_PRELOAD is not a name of a tool Claudestrator reads', 'line 8: not NAME=value']);
});

test('env file: what the environment has wins, a missing file is nothing, and a file others can read is said', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-envfile-'));
  const env: NodeJS.ProcessEnv = { ATLASSIAN_EMAIL: 'from-shell@example.com' };
  assert.deepEqual(await applyEnvFile({ file: envFile(home), env }), { applied: [], skipped: [] });

  fs.mkdirSync(path.join(home, '.claudestrator'));
  fs.writeFileSync(envFile(home), 'ATLASSIAN_EMAIL=from-file@example.com\nATLASSIAN_API_TOKEN=t\n', { mode: 0o600 });
  assert.deepEqual(await applyEnvFile({ file: envFile(home), env }), { applied: ['ATLASSIAN_API_TOKEN'], skipped: [] });
  assert.deepEqual([env.ATLASSIAN_EMAIL, env.ATLASSIAN_API_TOKEN], ['from-shell@example.com', 't']);

  fs.chmodSync(envFile(home), 0o644);
  const open = await applyEnvFile({ file: envFile(home), env: {} });
  assert.match(open.skipped[0]!, /can be read by other users: chmod 600 it/);
  assert.ok(!JSON.stringify(open).includes('"t"'), 'a value is never in what is said');
});
