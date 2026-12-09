// Claudestrator's own temp folder: made by this user, nobody else's, never a link to another folder.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ownTemp, ownTempRoot, writeAtomic, writeReplacing } from '../src/files';

/** Runs `body` with the temp folder and the runtime folder pointed at a new folder of the test's own. */
async function inTempFolder(body: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cs-files-'));
  const saved = { TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  process.env.TMPDIR = tmp;
  delete process.env.XDG_RUNTIME_DIR;
  try {
    await body(tmp);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
}

const posix = process.platform !== 'win32';

test('files: ownTemp makes the folder private to this user', { skip: !posix }, async () => {
  await inTempFolder(async (tmp) => {
    const dir = await ownTemp('x-');
    assert.ok(dir.startsWith(ownTempRoot() + path.sep));
    assert.equal(ownTempRoot(), path.join(tmp, `claudestrator-${process.getuid!()}`));
    assert.equal((await fs.promises.stat(ownTempRoot())).mode & 0o777, 0o700);
  });
});

test('files: ownTemp closes a folder of ours that is open to others, and refuses a link planted at its name', { skip: !posix }, async () => {
  await inTempFolder(async () => {
    await fs.promises.mkdir(ownTempRoot(), { mode: 0o755 });
    await fs.promises.chmod(ownTempRoot(), 0o755);
    await ownTemp('x-');
    assert.equal((await fs.promises.stat(ownTempRoot())).mode & 0o777, 0o700, 'a mode too open is closed');
  });
  await inTempFolder(async (tmp) => {
    const elsewhere = path.join(tmp, 'elsewhere');
    await fs.promises.mkdir(elsewhere, { mode: 0o700 });
    await fs.promises.symlink(elsewhere, ownTempRoot());
    await assert.rejects(ownTemp('x-'), /is not a folder of ours/);
    assert.deepEqual(await fs.promises.readdir(elsewhere), [], 'nothing was made in the folder the link points to');
  });
  await inTempFolder(async () => {
    await fs.promises.writeFile(ownTempRoot(), 'a file');
    await assert.rejects(ownTemp('x-'), /is not a folder of ours/);
  });
});

test('files: ownTempRoot lives in the runtime folder of the user when there is one', { skip: !posix }, async () => {
  await inTempFolder(async (tmp) => {
    const runtime = path.join(tmp, 'run');
    process.env.XDG_RUNTIME_DIR = runtime;
    assert.equal(ownTempRoot(), path.join(runtime, `claudestrator-${process.getuid!()}`));
    assert.ok((await ownTemp('x-')).startsWith(runtime + path.sep));
  });
});

test('files: writeAtomic gives a file the mode asked for from the start, over the one it had', { skip: !posix }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-atomic-'));
  const file = path.join(dir, 'mcp.json');
  await writeAtomic(file, '{}', { mode: 0o600 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  await writeAtomic(file, '{"a":1}', { mode: 0o600 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'a file left open to others is closed again');
  await writeAtomic(file, '{"a":2}');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'none asked: its own');
  assert.deepEqual(fs.readdirSync(dir), ['mcp.json'], 'no temporary file left');
});

test('files: writeAtomic that fails midway leaves the file as it was, no temporary file, and a private file private', { skip: !posix }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-atomic-fail-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"old":true}', { mode: 0o600 });
  const realWrite = fs.promises.writeFile;
  const realRename = fs.promises.rename;

  // The disk fills halfway through the text.
  const full = t.mock.method(fs.promises, 'writeFile', async (to: fs.PathLike, text: string, options?: fs.WriteFileOptions) => {
    await realWrite(to, text.slice(0, text.length / 2), options);
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });
  await assert.rejects(writeAtomic(file, `{"new":"${'x'.repeat(4096)}"}`), /no space/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"old":true}', 'the file as it was, not half the new text');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json'], 'no temporary file left');
  full.mock.restore();

  // The rename fails: the new text, whole, is in no file.
  const stuck = t.mock.method(fs.promises, 'rename', async () => {
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  await assert.rejects(writeAtomic(file, '{"new":1}'), /busy/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"old":true}');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json'], 'no temporary file left');
  stuck.mock.restore();

  // Written: private from the moment its text is on disk, not made so after it is in place.
  const modes: number[] = [];
  t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    modes.push(fs.statSync(from).mode & 0o777);
    await realRename(from, to);
  });
  await writeAtomic(file, '{"new":2}');
  assert.deepEqual(modes, [0o600], 'the temporary file had its mode before it took the name');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"new":2}');
});

test('files: writeReplacing with a mode writes a secret private from the start, and replaces a link at its name', { skip: !posix }, async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cs-replacing-'));
  try {
    const elsewhere = path.join(dir, 'elsewhere');
    await fs.promises.writeFile(elsewhere, 'theirs');
    const token = path.join(dir, 'token');
    await fs.promises.symlink(elsewhere, token);
    await writeReplacing(token, 'secret', { mode: 0o600 });
    assert.equal((await fs.promises.lstat(token)).isSymbolicLink(), false);
    assert.equal(await fs.promises.readFile(token, 'utf8'), 'secret');
    assert.equal((await fs.promises.stat(token)).mode & 0o777, 0o600);
    assert.equal(await fs.promises.readFile(elsewhere, 'utf8'), 'theirs', 'the file the link named is untouched');
    assert.deepEqual((await fs.promises.readdir(dir)).sort(), ['elsewhere', 'token'], 'no temporary file left');
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
