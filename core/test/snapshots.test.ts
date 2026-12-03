// Earlier versions of config.yaml: taken before the dashboard changes it, at most once every 15 minutes and never twice
// the same, the newest kept; shown as what restoring one would change, and put back whole once it validates.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';
import { lineDiff } from '../src/lines';
import { listSnapshots, readSnapshot, snapshotBefore, snapshotTime } from '../src/snapshots';
import { resolveLayout } from '../src/state';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const at = (minute: number): Date => new Date(Date.UTC(2026, 10, 30, 10, minute, 0, 5));

test('snapshots: the first change keeps the file as it was; one within 15 minutes, or the same text, keeps nothing', async () => {
  const dir = tmp('cs-snap-');
  const file = path.join(dir, 'config.yaml');
  const snaps = path.join(dir, 'snaps');
  assert.equal(await snapshotBefore({ file, dir: snaps, now: at(0) }), null, 'no file yet: nothing to keep');

  fs.writeFileSync(file, 'baseBranch: main\n');
  const first = await snapshotBefore({ file, dir: snaps, now: at(0) });
  assert.deepEqual(first, { name: 'config-20261130T100000005Z.yaml', at: '2026-11-30T10:00:00.005Z' });
  assert.equal(fs.readFileSync(path.join(snaps, '.gitignore'), 'utf8'), '*\n', 'never in a commit');
  assert.equal(snapshotTime(first!.name), first!.at);

  fs.writeFileSync(file, 'baseBranch: develop\n');
  assert.equal(await snapshotBefore({ file, dir: snaps, now: at(14) }), null, 'within 15 minutes of the last');
  fs.writeFileSync(file, 'baseBranch: main\n');
  assert.equal(await snapshotBefore({ file, dir: snaps, now: at(20) }), null, 'the same text as the newest');
  fs.writeFileSync(file, 'baseBranch: release\n');
  assert.ok(await snapshotBefore({ file, dir: snaps, now: at(20) }));
  assert.deepEqual((await listSnapshots(snaps)).map((s) => s.at), ['2026-11-30T10:20:00.005Z', '2026-11-30T10:00:00.005Z'], 'newest first');
});

test('snapshots: the newest are kept, a stray file is not one, and only a snapshot name is read', async () => {
  const dir = tmp('cs-snap-keep-');
  const file = path.join(dir, 'config.yaml');
  const snaps = path.join(dir, 'snaps');
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(file, `round: ${i}\n`);
    await snapshotBefore({ file, dir: snaps, now: at(i * 20), keep: 3 });
  }
  fs.writeFileSync(path.join(snaps, 'notes.txt'), 'mine');
  const kept = await listSnapshots(snaps);
  assert.equal(kept.length, 3);
  assert.equal(await readSnapshot(snaps, kept[2]!.name), 'round: 2\n', 'the oldest two are gone');
  assert.ok(fs.existsSync(path.join(snaps, 'notes.txt')), 'what is not a snapshot is left alone');
  await assert.rejects(readSnapshot(snaps, '../config.yaml'), /not a config snapshot/);
  assert.deepEqual(await listSnapshots(path.join(dir, 'none')), []);
});

test('snapshots: a link planted under the next name is replaced, not written through', { skip: process.platform === 'win32' && 'symlinks need admin rights' }, async () => {
  const dir = tmp('cs-snap-link-');
  const file = path.join(dir, 'config.yaml');
  const snaps = path.join(dir, 'snaps');
  const victim = path.join(dir, 'victim');
  fs.writeFileSync(victim, 'untouched');
  fs.writeFileSync(file, 'a: 1\n');
  fs.mkdirSync(snaps);
  fs.symlinkSync(victim, path.join(snaps, 'config-20261130T100000005Z.yaml'));
  // The planted link reads as the newest snapshot; an hour later the next is taken beside it.
  await snapshotBefore({ file, dir: snaps, now: at(0), everyMs: 0 });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');
});

test('lines: a diff shows what changed with a few lines around it, and how many it left out', () => {
  const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n');
  const after = ['a', 'b', 'c', 'd', 'e', 'F', 'g', 'h', 'i', 'j', 'k'].join('\n');
  assert.deepEqual(lineDiff({ before, after, context: 1 }), [
    { kind: 'gap', text: '4 unchanged lines' },
    { kind: 'same', text: 'e' },
    { kind: 'del', text: 'f' },
    { kind: 'add', text: 'F' },
    { kind: 'same', text: 'g' },
    { kind: 'gap', text: '2 unchanged lines' },
    { kind: 'same', text: 'j' },
    { kind: 'add', text: 'k' },
  ]);
  assert.deepEqual(lineDiff({ before: 'same\n', after: 'same\n' }), [], 'nothing changed: nothing to show');
});

test('config: the dashboard keeps the project config as it was before its change, and puts a snapshot back whole', async () => {
  const ws = tmp('cs-snap-ws-');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  const file = config.projectConfigFile(ws);
  fs.writeFileSync(file, '# ours\nbaseBranch: main\n');
  const home = tmp('cs-snap-home-');
  await config.editProjectConfig(ws, (doc) => doc.setIn(['baseBranch'], 'develop'), { home });
  const { project } = await config.configSnapshots({ workspace: ws, home });
  assert.equal(project.length, 1);
  const dir = await config.projectSnapshotsDir({ workspace: ws, home });
  assert.equal(dir, (await resolveLayout({ workspace: ws, home })).snapshots);
  assert.ok(dir.startsWith(path.join(home, '.claudestrator', 'projects') + path.sep), 'in the work directory');
  assert.ok(!fs.existsSync(path.join(ws, '.orch')), 'none in the workspace');
  assert.equal(await readSnapshot(dir, project[0]!.name), '# ours\nbaseBranch: main\n', 'as it was, comments and all');
  assert.ok(config.protectedPaths({ workspace: ws, layout: await resolveLayout({ workspace: ws, home }), config: { sources: [] } }).includes(dir), 'no agent writes the snapshots');

  const diff = await config.configSnapshotDiff({ workspace: ws, home, scope: 'project', name: project[0]!.name });
  assert.deepEqual(diff.filter((l) => l.kind !== 'same'), [{ kind: 'del', text: 'baseBranch: develop' }, { kind: 'add', text: 'baseBranch: main' }], 'what restoring it would change');

  await config.restoreConfigSnapshot({ workspace: ws, home, scope: 'project', name: project[0]!.name });
  assert.equal(fs.readFileSync(file, 'utf8'), '# ours\nbaseBranch: main\n');
  const after = await listSnapshots(dir);
  assert.equal(after.length, 2, 'the config it replaced is kept too, at once');
  assert.equal(await readSnapshot(dir, after[0]!.name), '# ours\nbaseBranch: develop\n');

  fs.writeFileSync(path.join(dir, 'config-20200101T000000000Z.yaml'), 'repos: [oops]\n');
  await assert.rejects(config.restoreConfigSnapshot({ workspace: ws, home, scope: 'project', name: 'config-20200101T000000000Z.yaml' }), /not a valid config any more/);
  assert.equal(fs.readFileSync(file, 'utf8'), '# ours\nbaseBranch: main\n', 'nothing written');
});
