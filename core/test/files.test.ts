// Claudestrator's own temp folder: made by this user, nobody else's, never a link to another folder.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ownTemp, ownTempRoot, writeAtomic } from '../src/files';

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
