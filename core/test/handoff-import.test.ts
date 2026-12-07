// A task received from another machine: the archive the sender wrote, taken in on a second set of real repos.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { exportTask, type ExportArgs } from '../src/handoff-export';
import { importTask, settleImport, type ImportArgs } from '../src/handoff-import';
import { MANIFEST_FILE, mapPath } from '../src/handoff';
import { EventStore, TaskService } from '../src/store';
import { workspaceLayout } from '../src/state';
import { git, workspace } from './helpers/e2e';
import { BRANCH, commit, reposOf, task, taskFolder } from './helpers/handoff';
import type { OrchEvent } from '../src/types';

const HANDOFF_ID = 'a'.repeat(32);
const BACK_ID = 'b'.repeat(32);
const NOW = () => new Date('2026-12-07T10:00:00.000Z');
const CONFIG = { agents: { planner: {}, developer: {} }, repos: {}, baseBranch: 'main' } as unknown as ImportArgs['here']['config'];
const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const lines = (file: string): string[] => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

interface Scene {
  /** The sending machine's workspace, and the receiving one's. */
  src: string;
  dst: string;
  srcApi: string;
  dstApi: string;
  archive: string;
}

/**
 * Two machines, each with a clone of `api` at main; on the first, the task's branch with a commit and work not yet
 * committed, the task handed over: its archive written. `dst: 'unrelated'` makes the receiving repo another history.
 */
async function scene({ dst: how = 'clone' }: { dst?: 'clone' | 'unrelated' } = {}): Promise<Scene> {
  const src = workspace(['api'], '');
  const srcApi = path.join(src, 'api');
  let dst: string;
  if (how === 'clone') {
    dst = tmp('cs-dst-');
    git(dst, 'clone', '-q', srcApi, 'api');
  } else {
    // A repo of its own: not the same history, and not the same objects either (an amended commit would keep the old one).
    dst = tmp('cs-dst-');
    fs.mkdirSync(path.join(dst, 'api'));
    git(path.join(dst, 'api'), 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dst, 'api', 'README.md'), 'another repo\n');
    git(path.join(dst, 'api'), 'add', '.');
    git(path.join(dst, 'api'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'other init');
  }
  const dstApi = path.join(dst, 'api');
  for (const dir of [srcApi, dstApi]) {
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'user.email', 't@t');
  }
  git(srcApi, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(srcApi, 'bets.txt'), 'cap\n');
  git(srcApi, 'add', '.');
  commit(srcApi, 'cap bets');
  fs.writeFileSync(path.join(srcApi, 'notes.txt'), 'unsaved\n');
  const state = task();
  const archive = path.join(tmp('cs-archive-'), 'archive');
  const r = await exportTask({ state, repos: reposOf(src, state), tasks: taskFolder(src).tasks, layout: workspaceLayout(src), workspace: src, machine: 'laptop', handoffId: HANDOFF_ID, out: archive, now: NOW });
  assert.ok(r.ok, JSON.stringify(r));
  return { src, dst, srcApi, dstApi, archive };
}

const intake = (s: Scene, patch: Partial<ImportArgs> = {}): ImportArgs => ({ archive: s.archive, layout: workspaceLayout(s.dst), workspace: s.dst, here: { config: CONFIG, claude: true }, now: NOW, ...patch });
const taskDir = (ws: string): string => path.join(workspaceLayout(ws).tasks, 'T-1');
const heads = (dir: string): string => git(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');

test('handoff import: the task arrives whole: its branch with the work, its folder, and a log that says it was received', async () => {
  const s = await scene();
  assert.deepEqual(await importTask(intake(s)), { ok: true, taskId: 'T-1', handoffId: HANDOFF_ID, already: false });

  assert.equal(git(s.dstApi, 'rev-parse', BRANCH), git(s.srcApi, 'rev-parse', BRANCH));
  assert.equal(git(s.dstApi, 'show', `${BRANCH}:notes.txt`), 'unsaved', 'the work that was not committed went with it');
  assert.equal(git(s.dstApi, 'for-each-ref', 'refs/handoff'), '', 'and no holding ref is left');

  const dst = workspaceLayout(s.dst);
  const state = await new TaskService({ layout: dst }).current('T-1');
  assert.deepEqual([state?.status, state?.handedOff], ['stopped', undefined]);
  assert.deepEqual(state?.pathMoves, [{ from: workspaceLayout(s.src).root, to: dst.root }, { from: s.src, to: s.dst }]);
  assert.equal(mapPath(path.join(s.src, 'api'), state!.pathMoves!), path.join(s.dst, 'api'), 'an old path of an agent reads as the new one');
  const last = JSON.parse(lines(path.join(taskDir(s.dst), 'events.ndjson')).pop()!) as OrchEvent;
  assert.deepEqual([last.type, (last as { handoffId?: string }).handoffId, (last as { from?: string }).from, last.seq], ['received', HANDOFF_ID, 'laptop', 3]);
  for (const f of ['ticket.md', 'plan/planner.md', 'transcripts/developer.ndjson']) assert.equal(fs.existsSync(path.join(taskDir(s.dst), f)), true, f);
  assert.deepEqual(fs.readdirSync(dst.tasks), ['T-1'], 'nothing half made is left beside it');
  assert.equal(fs.existsSync(path.join(taskDir(s.dst), 'repos')), false, 'the bundles are not kept in the task');
});

test('handoff import: the same archive again is the task received already, and changes nothing', async () => {
  const s = await scene();
  assert.ok((await importTask(intake(s))).ok);
  const [log, branches] = [lines(path.join(taskDir(s.dst), 'events.ndjson')), heads(s.dstApi)];
  assert.deepEqual(await importTask(intake(s)), { ok: true, taskId: 'T-1', handoffId: HANDOFF_ID, already: true });
  assert.deepEqual([lines(path.join(taskDir(s.dst), 'events.ndjson')), heads(s.dstApi)], [log, branches]);
});

test('handoff import: an archive that is not what its manifest says is refused, and nothing is put in place', async () => {
  const s = await scene();
  const variants: [string, (dir: string) => void, RegExp][] = [
    ['a file that changed', (d) => fs.appendFileSync(path.join(d, 'ticket.md'), 'x'), /ticket\.md is not what the manifest says/],
    ['a file that is not listed', (d) => fs.writeFileSync(path.join(d, 'extra.txt'), 'x'), /extra\.txt is in the archive and not in its manifest/],
    ['a listed file that is gone', (d) => fs.rmSync(path.join(d, 'plan', 'planner.md')), /plan\/planner\.md is in the manifest and not in the archive/],
    ['a link', (d) => fs.symlinkSync('/etc/hosts', path.join(d, 'link')), /link in the archive is not a regular file/],
    ['no manifest', (d) => fs.rmSync(path.join(d, MANIFEST_FILE)), /the archive has no manifest\.json/],
  ];
  for (const [what, tamper, said] of variants) {
    const copy = path.join(tmp('cs-copy-'), 'archive');
    fs.cpSync(s.archive, copy, { recursive: true });
    tamper(copy);
    const r = await importTask(intake(s, { archive: copy }));
    assert.ok(!r.ok, what);
    assert.deepEqual(r.blocks.map((b) => b.code), ['bad_archive'], what);
    assert.match(r.blocks[0]!.message, said, what);
    assert.equal(fs.existsSync(taskDir(s.dst)), false, `${what}: no task`);
    assert.equal(git(s.dstApi, 'branch', '--list', BRANCH), '', `${what}: no branch`);
  }
});

test('handoff import: a machine that does not have the commit the branch starts from refuses it, and its repo is as it was', async () => {
  const s = await scene({ dst: 'unrelated' });
  const before = heads(s.dstApi);
  const r = await importTask(intake(s));
  assert.ok(!r.ok);
  assert.deepEqual(r.blocks.map((b) => [b.code, b.repo]), [['base_missing', 'api']]);
  assert.deepEqual([heads(s.dstApi), fs.existsSync(taskDir(s.dst))], [before, false]);
});

test('handoff import: a branch of the same name here that went another way, or is checked out where it would move, is not touched', async () => {
  const diverged = await scene();
  git(diverged.dstApi, 'branch', BRANCH, 'main');
  git(diverged.dstApi, 'checkout', '-q', BRANCH);
  fs.writeFileSync(path.join(diverged.dstApi, 'mine.txt'), 'mine\n');
  git(diverged.dstApi, 'add', '.');
  commit(diverged.dstApi, 'mine');
  git(diverged.dstApi, 'checkout', '-q', 'main');
  const mine = git(diverged.dstApi, 'rev-parse', BRANCH);
  const a = await importTask(intake(diverged));
  assert.ok(!a.ok);
  assert.deepEqual(a.blocks.map((b) => b.code), ['branch_diverged']);
  assert.deepEqual([git(diverged.dstApi, 'rev-parse', BRANCH), git(diverged.dstApi, 'for-each-ref', 'refs/handoff'), fs.existsSync(taskDir(diverged.dst))], [mine, '', false]);

  const here = await scene();
  git(here.dstApi, 'checkout', '-q', '-b', BRANCH);
  const b = await importTask(intake(here));
  assert.ok(!b.ok);
  assert.deepEqual(b.blocks.map((x) => x.code), ['branch_checked_out']);
  assert.equal(git(here.dstApi, 'rev-parse', BRANCH), git(here.dstApi, 'rev-parse', 'main'), 'it did not move');
});

test('handoff import: a task of that id that this machine has, and did not hand away, is not replaced', async () => {
  const s = await scene();
  taskFolder(s.dst);
  const before = lines(path.join(taskDir(s.dst), 'events.ndjson'));
  const r = await importTask(intake(s));
  assert.ok(!r.ok);
  assert.deepEqual(r.blocks.map((b) => b.code), ['task_exists']);
  assert.deepEqual(lines(path.join(taskDir(s.dst), 'events.ndjson')), before);
  assert.equal(git(s.dstApi, 'branch', '--list', BRANCH), '');
});

test('handoff import: a task handed away comes back, with the work done meanwhile, and replaces what it left', async () => {
  const s = await scene();
  assert.ok((await importTask(intake(s))).ok);

  // The laptop gave the task up (the sender's last step) and its checkout went back to main.
  const srcLog = path.join(workspaceLayout(s.src).tasks, 'T-1', 'events.ndjson');
  await new EventStore(srcLog).append({ type: 'handed_off', handoffId: HANDOFF_ID, to: 'droplet', at: NOW().toISOString() });
  git(s.srcApi, 'checkout', '-q', 'main');
  const handedAway = fs.readFileSync(srcLog, 'utf8');

  // The droplet works on: one more commit; then hands it back.
  git(s.dstApi, 'checkout', '-q', BRANCH);
  fs.writeFileSync(path.join(s.dstApi, 'more.txt'), 'done on the droplet\n');
  git(s.dstApi, 'add', '.');
  commit(s.dstApi, 'more');
  const dstLayout = workspaceLayout(s.dst);
  const state = task();
  const back: ExportArgs = { state, repos: reposOf(s.dst, state), tasks: { dir: () => taskDir(s.dst), locked: (_id, fn) => fn() }, layout: dstLayout, workspace: s.dst, machine: 'droplet', handoffId: BACK_ID, out: path.join(tmp('cs-back-'), 'archive'), now: NOW };
  assert.ok((await exportTask(back)).ok);
  const comeBack = (): ImportArgs => ({ archive: back.out, layout: workspaceLayout(s.src), workspace: s.src, here: { config: CONFIG, claude: true }, now: NOW });

  // A log here that went another way since it was handed away is not dropped for the one that comes back.
  fs.writeFileSync(srcLog, handedAway.replace('2026-12-07T09:00:00.000Z', '2026-01-01T00:00:00.000Z'));
  const refused = await importTask(comeBack());
  assert.ok(!refused.ok);
  assert.deepEqual(refused.blocks.map((b) => b.code), ['journal_differs']);
  assert.equal(git(s.srcApi, 'rev-parse', BRANCH), git(s.dstApi, 'rev-parse', `${BRANCH}~1`), 'and the branch did not move');

  fs.writeFileSync(srcLog, handedAway);
  assert.deepEqual(await importTask(comeBack()), { ok: true, taskId: 'T-1', handoffId: BACK_ID, already: false });
  const srcLayout = workspaceLayout(s.src);
  const got = await new TaskService({ layout: srcLayout }).current('T-1');
  assert.deepEqual([got?.status, got?.handedOff], ['stopped', undefined], 'it is the laptop\'s again');
  assert.equal(git(s.srcApi, 'rev-parse', BRANCH), git(s.dstApi, 'rev-parse', BRANCH), 'with the commit made on the droplet');
  assert.equal(mapPath(path.join(s.src, 'api'), got!.pathMoves!), path.join(s.src, 'api'), 'a path goes there and back as it was');
  assert.deepEqual(fs.readdirSync(srcLayout.tasks), ['T-1']);
});

test('handoff settle: an import the sender gave up on is stopped for good, and one that came in is said to have', async () => {
  const s = await scene();
  const layout = workspaceLayout(s.dst);
  const id = HANDOFF_ID;
  const staging = path.join(layout.tasks, `.incoming-${id}`);

  // Nothing came in: the sender's claim keeps the late import out.
  assert.deepEqual(await settleImport({ layout, taskId: 'T-1', handoffId: id }), { received: false });
  const late = await importTask(intake(s));
  assert.ok(!late.ok);
  assert.deepEqual(late.blocks.map((b) => b.code), ['cancelled']);
  assert.deepEqual([fs.existsSync(taskDir(s.dst)), fs.existsSync(staging)], [false, false], 'and nothing is left of it');

  // One that came in is said to have, and leaves no claim behind.
  const done = await scene();
  assert.ok((await importTask(intake(done))).ok);
  const doneLayout = workspaceLayout(done.dst);
  assert.deepEqual(await settleImport({ layout: doneLayout, taskId: 'T-1', handoffId: id }), { received: true });
  assert.deepEqual(fs.readdirSync(doneLayout.tasks), ['T-1']);
});

test('handoff settle: an import that claimed the handoff gets a moment to finish; one that never does has died, and goes', async () => {
  const finishing = await scene();
  const layout = workspaceLayout(finishing.dst);
  fs.mkdirSync(layout.tasks, { recursive: true });
  fs.writeFileSync(path.join(layout.tasks, `.decided-${HANDOFF_ID}`), 'import');
  // Its rename lands a little later: the task's log, with the event.
  setTimeout(() => {
    fs.mkdirSync(taskDir(finishing.dst), { recursive: true });
    fs.writeFileSync(path.join(taskDir(finishing.dst), 'events.ndjson'), `${JSON.stringify({ seq: 3, type: 'received', handoffId: HANDOFF_ID, from: 'laptop', moves: [], at: NOW().toISOString() })}\n`);
  }, 150);
  assert.deepEqual(await settleImport({ layout, taskId: 'T-1', handoffId: HANDOFF_ID, commitWaitMs: 3000 }), { received: true });

  const died = await scene();
  const diedLayout = workspaceLayout(died.dst);
  fs.mkdirSync(path.join(diedLayout.tasks, `.incoming-${HANDOFF_ID}`), { recursive: true });
  fs.writeFileSync(path.join(diedLayout.tasks, `.decided-${HANDOFF_ID}`), 'import');
  assert.deepEqual(await settleImport({ layout: diedLayout, taskId: 'T-1', handoffId: HANDOFF_ID, commitWaitMs: 100 }), { received: false });
  assert.equal(fs.existsSync(path.join(diedLayout.tasks, `.incoming-${HANDOFF_ID}`)), false);
  const retry = await importTask(intake(died));
  assert.ok(!retry.ok && retry.blocks[0]!.code === 'cancelled', 'it is not let in after');

  await assert.rejects(settleImport({ layout, taskId: '../T-1', handoffId: HANDOFF_ID }));
  await assert.rejects(settleImport({ layout, taskId: 'T-1', handoffId: '../x' }));
});
