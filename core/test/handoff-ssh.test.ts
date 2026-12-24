// What a machine reached over ssh answers, read as what it is: from outside, so anything odd is no answer.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { parseImportResult, sshPipe, sshReceiver, tarOf } from '../src/handoff-ssh';
import { sshOfferLink } from '../src/handoff-take';
import { sshProcess, type MachineConfig } from '../src/machines';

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

const MACHINE: MachineConfig = { name: 'box', ssh: 'box', workspace: '/srv/app', cli: '/c' };

/** Runs `fn` with this script as the `ssh` that is found; a `fn` still at it after 10 s waits for something that never comes. */
async function withSsh(script: string, fn: () => Promise<unknown>): Promise<unknown> {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ssh-bin-'));
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([fn(), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('still waiting after 10 s')), 10_000)))]);
  } finally {
    clearTimeout(timer);
    process.env.PATH = PATH;
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

test('handoff ssh: a link that ends before the archive is read says so itself, however big the archive', { skip: process.platform === 'win32' && 'a sh script as ssh' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tar-big-'));
  // More than the pipes between tar and ssh hold.
  fs.writeFileSync(path.join(dir, 'api.bundle'), Buffer.alloc(5 << 20, 1));
  const receiver = sshReceiver({ machine: MACHINE, ssh: sshProcess(), pipe: sshPipe() });
  await withSsh('echo "ssh: connect to host box port 22: No route to host" >&2; exit 255', async () => {
    await assert.rejects(receiver.send(dir), /box gave no answer to the handoff \(ssh 255\): ssh: connect to host box port 22: No route to host/);
  });
});

test('handoff ssh: a tar that fails is why the archive did not go, not the link', async () => {
  const pipe = { run: async ({ stdin }: { stdin: NodeJS.ReadableStream }) => {
    for await (const _ of stdin) continue;
    return { code: 2, stdout: '', stderr: 'tar: truncated' };
  } };
  await assert.rejects(sshReceiver({ machine: MACHINE, ssh: sshProcess(), pipe }).send(path.join(os.tmpdir(), 'cs-no-such-folder')), /tar failed/);
});

test('handoff ssh: a fetch whose tar cannot unpack here ends the link and says why', { skip: process.platform === 'win32' && 'a sh script as ssh' }, async () => {
  const link = sshOfferLink({ machine: MACHINE, ssh: sshProcess() });
  await withSsh('exec cat /dev/zero', async () => {
    await assert.rejects(link.fetch({ taskId: 'T-1', into: path.join(os.tmpdir(), 'cs-no-such-folder') }), /the task was not fetched \(ssh cut off, tar \d+\): .*cs-no-such-folder/);
  });
});
