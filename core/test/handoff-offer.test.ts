// A task offered back to a machine that cannot be reached (a laptop), which takes it over its own link: the machine with
// the task is a workspace here, the laptop a second one, and the link between them a fake that reads the first's offer
// and copies its archive, and that drops where a test says.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { importTask, type ImportArgs } from '../src/handoff-import';
import { INTENT_FILE } from '../src/handoff-intent';
import { finishOffer, offerArchive, offerTask, readOffer, type OfferArgs } from '../src/handoff-offer';
import { parseOfferAnswer, takeOffer, type OfferLink } from '../src/handoff-take';
import { offerBack } from '../src/handoff-task';
import { TaskService } from '../src/store';
import { summary, type ViewEngine } from '../src/view';
import { workspaceLayout } from '../src/state';
import { git, workspace } from './helpers/e2e';
import { BRANCH, commit, plannedJournal, reposOf, task, taskFolder } from './helpers/handoff';
import type { TaskStatus } from '../src/types';

const CONFIG = { agents: { planner: {}, developer: {} }, repos: {}, baseBranch: 'main' } as unknown as ImportArgs['here']['config'];

function scene(config: ImportArgs['here']['config'] = CONFIG) {
  const src = workspace(['api'], '');
  const dst = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-laptop-')));
  git(dst, 'clone', '-q', path.join(src, 'api'), 'api');
  const srcApi = path.join(src, 'api');
  git(srcApi, 'config', 'user.name', 't');
  git(srcApi, 'config', 'user.email', 't@t');
  git(srcApi, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(srcApi, 'bets.txt'), 'cap\n');
  git(srcApi, 'add', '.');
  commit(srcApi, 'cap bets');
  const { dir } = taskFolder(src);
  fs.rmSync(path.join(dir, '.lock'));
  fs.rmSync(path.join(dir, 'run.lease'));
  fs.writeFileSync(path.join(dir, 'events.ndjson'), plannedJournal());
  const layout = workspaceLayout(src);
  const store = new TaskService({ layout });
  const args: OfferArgs = { taskId: 'T-1', store, repos: reposOf(src, task()), layout, workspace: src, machine: 'droplet', to: 'laptop', goesOn: true };
  const did: string[] = [];
  /** The link from the laptop; `drop` makes the named step throw once. */
  const drop = new Set<string>();
  const fail = (step: string): void => {
    if (!drop.delete(step)) return;
    throw new Error('ssh: connection reset');
  };
  const link: OfferLink = {
    offer: async (taskId) => (did.push('offer'), fail('offer'), readOffer({ layout, taskId })),
    fetch: async ({ taskId, into }) => {
      did.push('fetch');
      fail('fetch');
      fs.cpSync(offerArchive(layout, taskId), into, { recursive: true });
    },
    taken: async (a) => {
      did.push(`taken ${a.received}`);
      fail('taken');
      await finishOffer({ store, layout, ...a });
    },
  };
  const dstLayout = workspaceLayout(dst);
  const take = (me = 'laptop') => takeOffer({ taskId: 'T-1', link, me, layout: dstLayout, receive: (archive) => importTask({ archive, layout: dstLayout, workspace: dst, here: { config, claude: true } }) });
  return { src, dst, store, layout, args, link, did, drop, take, dstStore: new TaskService({ layout: dstLayout }) };
}

type Scene = ReturnType<typeof scene>;
const offeredHere = (s: Scene): boolean => fs.existsSync(path.join(s.store.dir('T-1'), INTENT_FILE)) || fs.existsSync(offerArchive(s.layout, 'T-1'));

test('handoff offer: the laptop takes the offered task, with its branch and where it came from; the machine says it went, and keeps nothing of the offer', async () => {
  const s = scene();
  const offered = await offerTask(s.args);
  assert.equal(offered.status, 'offered', JSON.stringify(offered));
  const took = await s.take();
  assert.deepEqual(took, { status: 'taken', taskId: 'T-1', goesOn: true }, JSON.stringify(took));
  assert.deepEqual(s.did, ['offer', 'fetch', 'taken true']);
  assert.equal((await s.store.current('T-1'))?.handedOff?.to, 'laptop');
  const here = await s.dstStore.current('T-1');
  assert.equal(here?.status, 'stopped');
  assert.equal(here?.cameFrom, 'droplet', 'Return on the laptop would send it back there');
  assert.equal(git(path.join(s.dst, 'api'), 'rev-parse', BRANCH), git(path.join(s.src, 'api'), 'rev-parse', BRANCH));
  assert.equal(offeredHere(s), false);
  assert.equal(await readOffer({ layout: s.layout, taskId: 'T-1' }), null);
});

test('handoff offer: while offered nothing runs it there; the same offer is made again for the same machine, none for another', async () => {
  const s = scene();
  const first = await offerTask(s.args);
  assert.equal(first.status, 'offered');
  const resumed = await s.store.dispatch('T-1', { type: 'resumed' });
  assert.equal(resumed.ok, false, 'the laptop may have it any moment');
  const again = await offerTask({ ...s.args, goesOn: false });
  assert.deepEqual(again, first, 'a second Return offers the archive already made');
  const other = await offerTask({ ...s.args, to: 'thinkpad' });
  assert.ok(other.status === 'refused' && /to laptop is not settled/.test(other.blocks[0]!.message), JSON.stringify(other));
  assert.deepEqual(await s.take('thinkpad'), { status: 'none', reason: 'T-1 is offered to laptop, not to thinkpad' });
  assert.deepEqual(s.did, ['offer'], 'nothing fetched for a machine it is not offered to');
});

test('handoff offer: the link drops after the task came in; taken again, it is not fetched twice, and the machine learns it went', async () => {
  const s = scene();
  await offerTask(s.args);
  s.drop.add('taken');
  await assert.rejects(s.take(), /connection reset/);
  assert.equal(offeredHere(s), true, 'the machine does not know yet');
  assert.equal((await s.store.current('T-1'))?.handedOff, undefined);
  s.did.length = 0;
  assert.equal((await s.take()).status, 'taken');
  assert.deepEqual(s.did, ['offer', 'taken true']);
  assert.equal((await s.store.current('T-1'))?.handedOff?.to, 'laptop');
  assert.equal(offeredHere(s), false);
});

test('handoff offer: a fetch cut off leaves the offer as it was, and the next take brings the task', async () => {
  const s = scene();
  await offerTask(s.args);
  s.drop.add('fetch');
  await assert.rejects(s.take(), /connection reset/);
  assert.equal(await s.dstStore.current('T-1').catch(() => null), null);
  assert.equal((await s.take()).status, 'taken');
});

test('handoff offer: a laptop that would not take it (an agent it lacks) says so: the task stays there, stopped, and can run again', async () => {
  const s = scene({ agents: { planner: {} }, repos: {}, baseBranch: 'main' } as unknown as ImportArgs['here']['config']);
  await offerTask(s.args);
  const r = await s.take();
  assert.ok(r.status === 'refused' && r.blocks[0]!.code === 'agent_missing', JSON.stringify(r));
  assert.deepEqual(s.did, ['offer', 'fetch', 'taken false']);
  assert.equal(offeredHere(s), false);
  const state = await s.store.current('T-1');
  assert.deepEqual([state?.status, state?.handedOff], ['stopped', undefined]);
  assert.equal((await s.store.dispatch('T-1', { type: 'resumed' })).ok, true);
});

test('handoff offer: told twice that it came in, the machine says so again; an offer it never made is an error', async () => {
  const s = scene();
  const offered = await offerTask(s.args);
  assert.equal(offered.status, 'offered');
  if (offered.status !== 'offered') return;
  const handoffId = offered.offer.handoffId;
  assert.deepEqual(await finishOffer({ store: s.store, layout: s.layout, taskId: 'T-1', handoffId, received: true }), { handedOff: true });
  assert.deepEqual(await finishOffer({ store: s.store, layout: s.layout, taskId: 'T-1', handoffId, received: true }), { handedOff: true });
  await assert.rejects(finishOffer({ store: s.store, layout: s.layout, taskId: 'T-1', handoffId: 'b'.repeat(32), received: true }), /no offer/);
});

test('handoff offer: what `handoff offer --json` prints is read as an offer, none, or no answer', () => {
  const offer = { handoffId: 'a'.repeat(32), to: 'laptop', goesOn: true, at: '2026-12-14T10:00:00.000Z' };
  assert.deepEqual(parseOfferAnswer(`noise\n${JSON.stringify({ offer })}\n`), { offer });
  assert.deepEqual(parseOfferAnswer('{"offer":null}'), { offer: null });
  for (const bad of ['', 'not json', '{}', '{"offer":{"handoffId":"x","to":"laptop","goesOn":true,"at":"t"}}', JSON.stringify({ offer: { ...offer, goesOn: 'yes' } })]) {
    assert.equal(parseOfferAnswer(bad), null, bad);
  }
});

function engine(status: TaskStatus, runs: boolean) {
  const did: string[] = [];
  const now = { status, runs };
  return {
    did,
    engine: {
      svc: { state: async () => ({ status: now.status }), runsElsewhere: async () => null },
      isRunning: () => now.runs,
      stop: async (_id: string, reason?: string) => {
        did.push(`stop ${reason}`);
        now.status = 'stopped';
        now.runs = false;
      },
      settled: async () => {},
      resume: async () => void did.push('resume here'),
    },
  };
}

test('offerBack: a task that runs is stopped and offered to go on there; one stopped stays stopped; one not offered goes on here', async () => {
  const OFFER = { handoffId: 'a'.repeat(32), to: 'laptop', goesOn: true, at: 'now' };
  const running = engine('active', true);
  let asked: boolean | null = null;
  const offer = await offerBack({ taskId: 'T-1', engine: running.engine, to: 'laptop', offer: async (goesOn) => ((asked = goesOn), { status: 'offered', offer: { ...OFFER, goesOn } }) });
  assert.equal(asked, true);
  assert.equal(offer.goesOn, true);
  assert.deepEqual(running.did, ['stop to hand it to laptop']);

  const stopped = engine('stopped', false);
  await offerBack({ taskId: 'T-1', engine: stopped.engine, to: 'laptop', offer: async (goesOn) => ((asked = goesOn), { status: 'offered', offer: { ...OFFER, goesOn } }) });
  assert.equal(asked, false);
  assert.deepEqual(stopped.did, []);

  const refused = engine('waiting', false);
  await assert.rejects(offerBack({ taskId: 'T-1', engine: refused.engine, to: 'laptop', offer: async () => ({ status: 'refused', blocks: [{ code: 'not_stopped', message: 'busy' }] }) }), /busy/);
  assert.deepEqual(refused.did, ['stop to hand it to laptop', 'resume here']);
});

test("handoff offer: a task's card says the machine it waits to be taken by, then, taken, the one it came from; one handed on says neither", async () => {
  const s = scene();
  const viewOf = (svc: TaskService) => ({ isRunning: () => false, lastError: () => null, queued: () => null, pendingPermissions: () => [], live: () => null, tracker: { cost: () => 0, usage: () => null, inTurn: () => false }, svc }) as unknown as ViewEngine;
  const card = async (svc: TaskService) => summary(viewOf(svc), { taskId: 'T-1', state: (await svc.state('T-1'))! });
  assert.equal((await card(s.store)).handingTo, undefined);
  assert.equal((await offerTask(s.args)).status, 'offered');
  assert.equal((await card(s.store)).handingTo, 'laptop', 'Return asked: it waits for the laptop');
  assert.equal((await s.take()).status, 'taken');
  const there = await card(s.store);
  assert.deepEqual([there.handingTo, there.cameFrom], [undefined, undefined], 'gone: nothing more to say there');
  const here = await card(s.dstStore);
  assert.deepEqual([here.cameFrom, here.handingTo], ['droplet', undefined], 'the phone can return it there');
});
