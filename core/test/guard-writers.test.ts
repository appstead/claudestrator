// What the guard holds an agent's writing commands to: the writers that are easy to forget, and paths read from input.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { guardBash } from '../src/guard';
import type { GuardContext } from '../src/guard';

const policy = { protectedBranches: ['main'], draftPrsOnly: true, forbidAiAttribution: true, allowNoVerify: false, sandbox: true, localPorts: false, network: [], writable: [], checkEnv: [], protectedChanges: 'ask' as const };
/** An agent working in /ws/api, the root of its repository. */
const ctx = (extra: Partial<GuardContext> = {}): GuardContext => ({ policy, cwd: '/ws/api', workspace: '/ws', home: '/home/u', agent: true, task: { taskId: 'T', canPush: false }, writeRoots: ['/ws/api'], branchOf: async () => 'feat/x', isRepoRoot: async (d) => d === '/ws/api', readFile: async () => null, ...extra });

async function verdictOf(command: string): Promise<string> {
  const verdict = await guardBash(command, ctx());
  return verdict.allow ? 'allowed' : verdict.reason;
}

test('guard: the writers that are easy to forget write only where the stage works', async () => {
  for (const command of [
    'zip /home/u/out.zip a.txt',
    'zip -r /home/u/x.zip src',
    'zip -O /home/u/x.zip a.txt',
    'openssl rand -out /home/u/rand.bin 32',
    'openssl genrsa -out /home/u/k.pem 2048',
    'openssl req -new -newkey rsa:2048 -keyout /home/u/k.pem -out r.csr',
    'gpg -o /home/u/x.gpg --encrypt a.txt',
    'gpg --output=/home/u/x.gpg --encrypt a.txt',
    'ssh-keygen -t ed25519 -f /home/u/.ssh/id_x -N ""',
    'ssh-keygen -p -f /home/u/.ssh/id_rsa',
    'base64 -o /home/u/x.b64 -i a.txt',
    'split -l 10 a.txt /home/u/part-',
    'xxd -r hex.txt /home/u/out.bin',
    'xxd a.bin /home/u/out.hex',
    "sqlite3 /home/u/x.db 'create table t(a)'",
    "sqlite3 :memory: '.output /home/u/x'",
    "sqlite3 :memory: \"vacuum into '/home/u/x.db'\"",
    `awk '{print > "/home/u/out"}' a.txt`,
    `awk '{print >> "/home/u/out"}' a.txt`,
    `awk '{print > $1".txt"}' a.txt`,
    `awk '{printf "%s", $1 > outfile}' a.txt`,
    `sed -n 'w /home/u/out' a.txt`,
    `sed -n -e '/x/w /home/u/out' a.txt`,
    `sed 's/a/b/w /home/u/out' a.txt`,
    `sed -ne '1,3w /home/u/out' a.txt`,
    `sed -e 's|a|b|gw /home/u/out' a.txt`,
    '7z a /home/u/x.7z src',
  ]) {
    assert.match(await verdictOf(command), /outside \/ws\/api|spell out the path/, command);
  }
  for (const command of [
    'zip -r out.zip src',
    'zip /tmp/out.zip a.txt',
    'zip -r - src | cat',
    'openssl rand -out /tmp/rand.bin 32',
    'openssl dgst -sha256 a.txt',
    'gpg --encrypt -o out.gpg a.txt',
    'ssh-keygen -l -f /home/u/.ssh/id_rsa.pub',
    'ssh-keygen -y -f /home/u/.ssh/id_rsa',
    'ssh-keygen -t ed25519 -f /tmp/k -N ""',
    'base64 -i a.txt',
    'base64 -o out.b64 -i a.txt',
    'split -l 10 a.txt part-',
    'xxd a.bin',
    'xxd -r hex.txt out.bin',
    'sqlite3 -readonly /home/u/x.db "select 1"',
    "sqlite3 :memory: 'select 1'",
    "sqlite3 test.db 'select 1'",
    `awk '{print $1}' a.txt`,
    `awk '$1 > 5 {print}' a.txt`,
    `awk '{print > "out.txt"}' a.txt`,
    `sed -n '1,3p' a.txt`,
    `sed 's/a/b/w out.txt' a.txt`,
    `sed -n 's/\\//-/p' a.txt`,
    `sed -n 'w /tmp/out' a.txt`,
    '7z a out.7z src',
  ]) {
    assert.equal(await verdictOf(command), 'allowed', command);
  }
});

test('guard: paths xargs or parallel read from input are not a write the guard can see', async () => {
  for (const command of ['echo /home/u/x | xargs touch', 'echo /home/u/x | xargs tee', 'echo /home/u/x | xargs truncate -s 0', 'echo /home/u/x | xargs cp a.txt', 'ls | parallel mkdir']) {
    assert.match(await verdictOf(command), /read from input is not allowed/, command);
  }
  for (const command of ['ls | xargs cp -t out', 'ls | xargs cat', 'ls | xargs grep foo', 'touch a.txt b.txt']) {
    assert.equal(await verdictOf(command), 'allowed', command);
  }
  // A replace string puts the input where the guard sees it as a variable.
  assert.match(await verdictOf('echo /home/u/x | xargs -I{} touch {}'), /spell out the path/);
});
