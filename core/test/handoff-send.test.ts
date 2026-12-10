// A task handed to another machine from this side, in two phases: the receiver here is a second workspace in the same
// process, and a dropped link is a receiver that throws, before or after it took the task in.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { importTask, settleImport, type ImportArgs } from '../src/handoff-import';
import { INTENT_FILE } from '../src/handoff-intent';
import { reconcileHandoff, sendTask, type Receiver, type SendArgs, type SendingStore } from '../src/handoff-send';
import { TaskService } from '../src/store';
import { sendFailure } from '../src/handoff-task';
import { statusOf } from '../src/view';
import { workspaceLayout } from '../src/state';
import { git, workspace } from './helpers/e2e';
import { BRANCH, commit, plannedJournal, reposOf, task, taskFolder } from './helpers/handoff';

const CONFIG = { agents: { planner: {}, developer: {} }, repos: {}, baseBranch: 'main' } as unknown as ImportArgs['here']['config'];

interface Scene {
  src: string;
  dst: string;
  store: TaskService;
  args: Omit<SendArgs, 'receiver'>;
  /** The receiver as a good link makes it. */
  receiver: Receiver;
}

function scene(config: ImportArgs['here']['config'] = CONFIG): Scene {
  const src = workspace(['api'], '');
  const dst = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-dst-')));
  git(dst, 'clone', '-q', path.join(src, 'api'), 'api');
  const srcApi = path.join(src, 'api');
  git(srcApi, 'config', 'user.name', 't');
  git(srcApi, 'config', 'user.email', 't@t');
  git(srcApi, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(srcApi, 'bets.txt'), 'cap\n');
  git(srcApi, 'add', '.');
  commit(srcApi, 'cap bets');
  const { dir } = taskFolder(src);
  // What taskFolder leaves for the export tests to skip is not what a real store holds here.
  fs.rmSync(path.join(dir, '.lock'));
  fs.rmSync(path.join(dir, 'run.lease'));
  fs.writeFileSync(path.join(dir, 'events.ndjson'), plannedJournal());
  const layout = workspaceLayout(dst);
  const receiver: Receiver = {
    send: (archive) => importTask({ archive, layout, workspace: dst, here: { config, claude: true } }),
    settle: (a) => settleImport({ layout, ...a, commitWaitMs: 100 }),
  };
  const store = new TaskService({ layout: workspaceLayout(src) });
  const state = task();
  return { src, dst, store, receiver, args: { taskId: 'T-1', store, repos: reposOf(src, state), layout: workspaceLayout(src), workspace: src, machine: 'laptop', to: 'droplet' } };
}

const intentFile = (s: Scene): string => path.join(s.store.dir('T-1'), INTENT_FILE);
const arrived = (s: Scene): boolean => fs.existsSync(path.join(workspaceLayout(s.dst).tasks, 'T-1', 'events.ndjson'));
const dropped = (): Error => new Error('ssh: connection reset');

test('handoff send: the receiver takes the task, this log says it was handed over, and nothing of the try is left', async () => {
  const s = scene();
  const r = await sendTask({ ...s.args, receiver: s.receiver });
  assert.equal(r.status, 'handed_off', JSON.stringify(r));
  const state = await s.store.current('T-1');
  assert.deepEqual(state?.handedOff && { to: state.handedOff.to }, { to: 'droplet' });
  assert.equal(arrived(s), true);
  assert.equal(git(path.join(s.dst, 'api'), 'rev-parse', BRANCH), git(path.join(s.src, 'api'), 'rev-parse', BRANCH), 'with its branch');
  assert.equal(fs.existsSync(intentFile(s)), false);
  const again = await s.store.takeLease('T-1');
  assert.ok(again.ok, 'the lease was let go');
  if (again.ok) await again.release();
  const second = await sendTask({ ...s.args, receiver: s.receiver });
  assert.equal(second.status, 'refused', 'a task handed over is not handed again');
});

test('handoff send: a receiver that says no leaves the task here, as it was', async () => {
  const s = scene({ agents: { planner: {} }, repos: {}, baseBranch: 'main' } as unknown as ImportArgs['here']['config']);
  const r = await sendTask({ ...s.args, receiver: s.receiver });
  assert.ok(r.status === 'refused' && r.blocks[0]!.code === 'agent_missing', JSON.stringify(r));
  assert.equal(fs.existsSync(intentFile(s)), false);
  assert.equal((await s.store.current('T-1'))?.handedOff, undefined);
  assert.equal(arrived(s), false);
});

test('handoff send: a task that is being run, or whose earlier try is not settled, is not sent', async () => {
  const s = scene();
  // Another service of the same store, as another run of the task would be: the lease is its own.
  const lease = await new TaskService({ layout: workspaceLayout(s.src) }).takeLease('T-1');
  assert.ok(lease.ok);
  const busy = await sendTask({ ...s.args, receiver: s.receiver });
  assert.ok(busy.status === 'refused' && /being run/.test(busy.blocks[0]!.message), JSON.stringify(busy));
  if (lease.ok) await lease.release();

  const down: Receiver = { send: async () => Promise.reject(dropped()), settle: async () => Promise.reject(dropped()) };
  assert.equal((await sendTask({ ...s.args, receiver: down })).status, 'pending');
  const next = await sendTask({ ...s.args, receiver: s.receiver });
  assert.ok(next.status === 'refused' && /not settled/.test(next.blocks[0]!.message), JSON.stringify(next));
});

test('handoff send: a link that drops before the task arrived, with the receiver reachable after, gives the handoff up', async () => {
  const s = scene();
  const receiver: Receiver = { ...s.receiver, send: async () => Promise.reject(dropped()) };
  const r = await sendTask({ ...s.args, receiver });
  assert.equal(r.status, 'abandoned', JSON.stringify(r));
  assert.equal(fs.existsSync(intentFile(s)), false);
  assert.equal((await s.store.current('T-1'))?.status, 'stopped');
  assert.equal(arrived(s), false);
});

test('handoff send: an answer lost after the task arrived still ends with the task handed over', async () => {
  const s = scene();
  const receiver: Receiver = { ...s.receiver, send: async (a) => { await s.receiver.send(a); throw dropped(); } };
  const r = await sendTask({ ...s.args, receiver });
  assert.equal(r.status, 'handed_off', JSON.stringify(r));
  assert.ok((await s.store.current('T-1'))?.handedOff);
  assert.equal(fs.existsSync(intentFile(s)), false);
});

test('handoff send: when nothing can be asked, the handoff stays pending, and reconcile ends it either way once the receiver answers', async () => {
  // The task arrived, then the link went: pending, then handed over.
  const a = scene();
  const lost: Receiver = { send: async (x) => { await a.receiver.send(x); throw dropped(); }, settle: async () => Promise.reject(dropped()) };
  const pending = await sendTask({ ...a.args, receiver: lost });
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.equal(fs.existsSync(intentFile(a)), true);
  assert.equal((await a.store.current('T-1'))?.handedOff, undefined);
  assert.equal((await reconcileHandoff({ taskId: 'T-1', store: a.store, receiver: lost })).status, 'pending');
  // Until it is settled the task is not run here: the other machine may have it.
  const refusedRun = await a.store.dispatch('T-1', { type: 'resumed' });
  assert.ok(!refusedRun.ok && refusedRun.error.code === 'handoff_pending', JSON.stringify(refusedRun));
  const done = await reconcileHandoff({ taskId: 'T-1', store: a.store, receiver: a.receiver });
  assert.equal(done.status, 'handed_off', JSON.stringify(done));
  assert.equal(fs.existsSync(intentFile(a)), false);
  assert.equal((await reconcileHandoff({ taskId: 'T-1', store: a.store, receiver: a.receiver })).status, 'none');

  // The task never arrived: abandoned, and the receiver will not take it late.
  const b = scene();
  const never: Receiver = { send: async () => Promise.reject(dropped()), settle: async () => Promise.reject(dropped()) };
  assert.equal((await sendTask({ ...b.args, receiver: never })).status, 'pending');
  assert.equal((await reconcileHandoff({ taskId: 'T-1', store: b.store, receiver: b.receiver })).status, 'abandoned');
  assert.equal(fs.existsSync(intentFile(b)), false);
  assert.equal((await b.store.current('T-1'))?.status, 'stopped');
  assert.equal(arrived(b), false);
  assert.ok((await b.store.dispatch('T-1', { type: 'resumed' })).ok, 'and once it is given up the task runs here again');
});

test('handoff send: a log that cannot be marked after the receiver took the task is pending, and reconcile marks it', async () => {
  const s = scene();
  let fail = true;
  const store: SendingStore = {
    dir: (id) => s.store.dir(id),
    locked: (id, fn) => s.store.locked(id, fn),
    current: (id) => s.store.current(id),
    takeLease: (id) => s.store.takeLease(id),
    dispatch: (id, body) => (fail ? Promise.resolve({ ok: false }) : s.store.dispatch(id, body)),
  };
  const r = await sendTask({ ...s.args, store, receiver: s.receiver });
  assert.equal(r.status, 'pending', JSON.stringify(r));
  assert.equal(arrived(s), true);
  fail = false;
  assert.equal((await reconcileHandoff({ taskId: 'T-1', store, receiver: s.receiver })).status, 'handed_off');
  assert.ok((await s.store.current('T-1'))?.handedOff);
});

test('handoff send: a task handed over shows as handed to its machine, and is not one to resume', async () => {
  const s = scene();
  const before = statusOf(await s.store.current('T-1'), {} as never);
  assert.equal(before.resumable, true);
  assert.equal((await sendTask({ ...s.args, receiver: s.receiver })).status, 'handed_off');
  const after = statusOf(await s.store.current('T-1'), {} as never);
  assert.deepEqual([after.key, after.label, after.resumable, after.group], ['handed', 'Handed to droplet', false, 'done']);
});

test('handoff send: each way a try can end is told in a sentence, and a task that is over there needs none', () => {
  assert.equal(sendFailure({ result: { status: 'handed_off', handoffId: 'x', to: 'droplet' }, to: 'droplet' }), null);
  assert.equal(sendFailure({ result: { status: 'refused', blocks: [{ code: 'secrets', message: 'one' }, { code: 'not_repo', message: 'two' }] }, to: 'droplet' }), 'one\ntwo');
  assert.match(sendFailure({ result: { status: 'abandoned', reason: 'ssh: reset' }, to: 'droplet' })!, /droplet did not take the task \(ssh: reset\); it is here, as it was/);
  assert.match(sendFailure({ result: { status: 'pending', handoffId: 'x', reason: 'ssh: reset' }, to: 'droplet' })!, /not known whether the task arrived/);
});

test('handoff send: a task opened, or sent again, in this process while it is on its way leaves that handoff alone', async () => {
  const s = scene();
  const settled: string[] = [];
  const receiver: Receiver = {
    send: async (archive) => {
      // The screen is drawn again as the task's log changes: it asks about a handoff it finds not settled.
      assert.deepEqual(await reconcileHandoff({ taskId: 'T-1', store: s.store, receiver }), { status: 'busy' });
      assert.equal((await sendTask({ ...s.args, receiver })).status, 'refused');
      return s.receiver.send(archive);
    },
    settle: async (a) => (settled.push(a.taskId), s.receiver.settle(a)),
  };
  assert.equal((await sendTask({ ...s.args, receiver })).status, 'handed_off');
  assert.deepEqual(settled, [], 'asking the receiver would have stopped the import');
  assert.ok(arrived(s));
  assert.deepEqual(await reconcileHandoff({ taskId: 'T-1', store: s.store, receiver }), { status: 'none' });
});
