// How a window finds the background engine of its workspace: its folder, socket and token, and a record that is
// believed only while its process lives and its socket answers.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

import { daemonPaths, ensurePrivateDir, newToken, otherEngines, prepareDirs, readInfo, readToken, removeInfo, sameToken, takeLock, lockHolder, workspaceKey, writeInfo } from '../src/daemon/discovery';
import { socketHome } from './fixtures/socket-home';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const posix = { skip: process.platform === 'win32' && 'POSIX sockets and file modes' };

test('daemon discovery: one folder per workspace and build; a socket path too long for the platform goes to the temp folder; a pipe on Windows', () => {
  const p = daemonPaths({ home: '/home/me', workspace: '/w/app', host: 'vscode', version: '1.2.3', platform: 'linux', tmp: '/tmp' });
  const key = workspaceKey('/w/app');
  assert.equal(p.dir, `/home/me/.claudestrator/engines/${key}-vscode-1.2.3`);
  assert.equal(p.socket, `${p.dir}/sock`);
  assert.equal(p.info, `${p.dir}/engine.json`);
  assert.notEqual(daemonPaths({ home: '/home/me', workspace: '/w/app', host: 'vscode', version: '1.2.4', platform: 'linux' }).dir, p.dir, 'another build');
  assert.notEqual(daemonPaths({ home: '/home/me', workspace: '/w/app', host: 'jetbrains', version: '1.2.3', platform: 'linux' }).dir, p.dir, 'another host');
  assert.equal(path.basename(daemonPaths({ home: '/home/me', workspace: '/w/app', host: 'desktop', version: '0.7.3', platform: 'linux' }).dir), `${key}-desktop-0.7.3`, "the desktop app's");
  assert.notEqual(workspaceKey('/w/other'), key);
  const long = daemonPaths({ home: `/home/${'x'.repeat(90)}`, workspace: '/w/app', host: 'vscode', version: '1.2.3', platform: 'darwin', tmp: '/var/T' });
  assert.match(long.socket, /^\/var\/T\/claudestrator-[^/]+\/[0-9a-f]{16}\.sock$/);
  const longTmp = daemonPaths({ home: `/home/${'x'.repeat(90)}`, workspace: '/w/app', host: 'vscode', version: `1.2.3-${'pre'.repeat(10)}`, platform: 'darwin', tmp: `/var/folders/${'t'.repeat(80)}/T` });
  assert.match(longTmp.socket, /^\/tmp\/claudestrator-[^/]+\/[0-9a-f]{16}\.sock$/, 'a temp folder too long as well: /tmp');
  assert.ok(Buffer.byteLength(longTmp.socket) <= 100);
  assert.equal(daemonPaths({ home: 'C:\\Users\\me', workspace: 'C:\\w', host: 'jetbrains', version: '1.0.0+x', platform: 'win32' }).socket, `\\\\.\\pipe\\claudestrator-${workspaceKey('C:\\w')}-jetbrains-1.0.0_x`);
});

test('daemon discovery: the folder and token are yours only; tokens compare whole', posix, async () => {
  const home = tmp('cs-daemon-home-');
  const p = daemonPaths({ home, workspace: '/w/app', host: 'vscode', version: '1.0.0' });
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o755 });
  await prepareDirs(p);
  assert.equal(fs.statSync(p.dir).mode & 0o777, 0o700, 'made private, also when it was there');
  const token = await newToken(p);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(p.token).mode & 0o777, 0o600);
  assert.equal(await readToken(p), token);
  assert.notEqual(await newToken(p), token, 'a new engine, a new token');
  assert.equal(sameToken('abc', 'abc'), true);
  assert.equal(sameToken('abc', 'abd'), false);
  assert.equal(sameToken('abc', 'ab'), false);
});

test("daemon discovery: a record is believed while its process lives and its socket answers; then it is gone, and so are the other builds' folders", posix, async () => {
  const home = socketHome('cs-daemon-info-');
  const p = daemonPaths({ home, workspace: '/w/app', host: 'vscode', version: '1.0.0' });
  await prepareDirs(p);
  assert.equal(await readInfo(p), null, 'none');
  fs.writeFileSync(p.info, '{broken');
  assert.equal(await readInfo(p), null, 'broken');

  const server = net.createServer().listen(p.socket);
  await new Promise((r) => server.once('listening', r));
  const info = { pid: process.pid, socket: p.socket, protocol: 1, version: '1.0.0', startedAt: new Date().toISOString() };
  await writeInfo(p, info);
  assert.equal(fs.statSync(p.info).mode & 0o777, 0o600);
  assert.deepEqual(await readInfo(p), info, 'up');

  const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
  await writeInfo(p, { ...info, pid: dead });
  assert.equal(await readInfo(p), null, 'its process is gone');

  await writeInfo(p, info);
  await new Promise((r) => server.close(r));
  assert.equal(await readInfo(p), null, 'its socket takes no connection');

  assert.equal(await takeLock(p), true, 'the first engine to start holds the folder');
  const other = spawnSync(process.execPath, ['-e', '0']).pid!;
  assert.equal(await takeLock(p, other), false, 'the second does not');
  fs.writeFileSync(p.lock, String(dead));
  assert.equal(await takeLock(p), true, 'one left by a process that is gone is taken over');

  // A lock left long ago, whose pid the system has given to another program since (here, this test's parent).
  const stranger = process.ppid;
  fs.writeFileSync(p.lock, String(stranger));
  assert.equal(await takeLock(p, other), false, 'a moment ago: an engine starting, with no record yet');
  const long = (Date.now() - 5 * 60_000) / 1000;
  fs.utimesSync(p.lock, long, long);
  assert.equal(await takeLock(p, other), true, 'long ago, with no engine up: the process is another program, the lock is taken over');
  assert.equal(await lockHolder(p), other);

  // The lock of the Telegram bot's hub: its holder has no record, but renews it and listens.
  const hub = { lock: p.lock, hub: p.socket };
  fs.writeFileSync(p.lock, String(stranger));
  assert.equal(await takeLock(hub, other), false, 'renewed a moment ago: the hub, starting or with no socket');
  fs.utimesSync(p.lock, long, long);
  const listening = net.createServer().listen(p.socket);
  await new Promise((r) => listening.once('listening', r));
  assert.equal(await takeLock(hub, other), false, 'silent for long, but it listens');
  await new Promise((r) => listening.close(r));
  assert.equal(await takeLock(hub, other), true, 'silent, and nothing listens: the process is another program');
  fs.rmSync(p.lock);

  // Two that find the same lock of a process gone, at once: one of them holds it.
  fs.writeFileSync(p.lock, String(dead));
  const both = await Promise.all([takeLock(p), takeLock(p, process.ppid)]);
  assert.equal(both.filter(Boolean).length, 1, JSON.stringify(both));
  // The engine that exits leaves another's lock and record alone.
  fs.writeFileSync(p.lock, String(process.ppid));
  fs.writeFileSync(p.info, '{}');
  await removeInfo(p);
  assert.ok(fs.existsSync(p.lock) && fs.existsSync(p.info), 'another holds the folder');
  fs.rmSync(p.lock);
  // An empty lock a moment old is one being written.
  fs.writeFileSync(p.lock, '');
  assert.equal(await takeLock(p), false);
  fs.rmSync(p.lock);

  await newToken(p);
  await removeInfo(p);
  assert.equal(fs.existsSync(p.info) || fs.existsSync(p.token) || fs.existsSync(p.lock), false);

  await prepareDirs(daemonPaths({ home, workspace: '/w/app', host: 'vscode', version: '0.9.0' }));
  await prepareDirs(daemonPaths({ home, workspace: '/w/app', host: 'jetbrains', version: '0.5.0' }));
  await prepareDirs(daemonPaths({ home, workspace: '/w/other', host: 'vscode', version: '0.9.0' }));
  assert.deepEqual((await otherEngines({ home, workspace: '/w/app', host: 'vscode', version: '1.0.0' })).map((d) => path.basename(d)), [`${workspaceKey('/w/app')}-vscode-0.9.0`], "not the JetBrains IDE's");
});

test('daemon discovery: a socket folder in the shared temp folder is yours and no link, or it is refused', posix, async () => {
  const base = tmp('cs-priv-');
  const mine = path.join(base, 'claudestrator-1', 'deep');
  await ensurePrivateDir(mine);
  assert.equal(fs.statSync(mine).mode & 0o777, 0o700);
  fs.chmodSync(mine, 0o755);
  await ensurePrivateDir(mine);
  assert.equal(fs.statSync(mine).mode & 0o777, 0o700, 'one made with other rights is tightened');

  const target = path.join(base, 'theirs');
  fs.mkdirSync(target, { mode: 0o755 });
  fs.symlinkSync(target, path.join(base, 'claudestrator-2'));
  await assert.rejects(ensurePrivateDir(path.join(base, 'claudestrator-2')), /not a plain folder/, 'a link to a folder of someone else’s');
  assert.equal(fs.statSync(target).mode & 0o777, 0o755, 'and what it points to is left alone');

  fs.writeFileSync(path.join(base, 'claudestrator-3'), 'a file');
  await assert.rejects(ensurePrivateDir(path.join(base, 'claudestrator-3')));
});
