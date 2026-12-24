// The tasks other machines offer back to this window's machine (src/offers.ts): taken in as they are listed, once each,
// and Bring here, which has the machine offer one first. Machines, engine and the taking in are fakes.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { OfferTaker, type TakeInArgs } from '../src/offers';
import type { Engine } from '../../core/src/engine';
import type { Machines, MachineView } from '../../core/src/machines';
import type { TakeResult } from '../../core/src/handoff-take';

const task = (taskId: string, offeredTo: string | null) => ({ taskId, title: taskId, status: 'Stopped', state: 'stopped', updatedAt: 'now', checkpoint: null, offeredTo });

function scene(results: Record<string, TakeResult | Error> = {}) {
  const did: string[] = [];
  const logs: string[] = [];
  let views: MachineView[] = [{ name: 'droplet', ssh: 'box', workspace: '~/app', state: 'connected', error: null, retryAt: null, tasks: [task('T-1', 'laptop'), task('T-2', 'thinkpad'), task('T-3', null)] }];
  const machines = {
    list: () => views,
    offer: async ({ machine, taskId, to }: { machine: string; taskId: string; to: string }) => void did.push(`offer ${machine} ${taskId} to ${to}`),
  } as unknown as Machines;
  const engine = { resume: async (taskId: string) => void did.push(`resume ${taskId}`) } as unknown as Engine;
  const takeIn = async ({ machine, taskId, me }: TakeInArgs): Promise<TakeResult> => {
    did.push(`take ${machine} ${taskId} as ${me}`);
    const r = results[taskId] ?? { status: 'taken', taskId, goesOn: false };
    if (r instanceof Error) throw r;
    return r;
  };
  const taker = new OfferTaker({ machines: () => machines, engine: () => engine, claude: () => true, log: (level, m) => void logs.push(`${level}: ${m}`), me: 'laptop', takeIn });
  return { taker, did, logs, set: (v: MachineView[]) => void (views = v) };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

test('offers: what is offered to this machine is taken in as it is listed, once; what is offered to another, or not at all, is not', async () => {
  const s = scene({ 'T-1': { status: 'taken', taskId: 'T-1', goesOn: true } });
  s.taker.scan();
  s.taker.scan();
  await settle();
  assert.deepEqual(s.did, ['take droplet T-1 as laptop', 'resume T-1']);
  assert.deepEqual(s.logs, ['info: T-1 came back from droplet and goes on here']);
});

test('offers: one that did not come in (the link dropped, or this machine refused it) is not tried again by itself', async () => {
  const s = scene({ 'T-1': new Error('ssh: connection reset') });
  s.taker.scan();
  await settle();
  s.taker.scan();
  await settle();
  assert.deepEqual(s.did, ['take droplet T-1 as laptop']);
  assert.deepEqual(s.logs, ['error: T-1 was not brought here from droplet: ssh: connection reset']);
  const refused = scene({ 'T-1': { status: 'refused', blocks: [{ code: 'agent_missing', message: 'no developer agent here' }] } });
  refused.taker.scan();
  await settle();
  assert.deepEqual(refused.logs, ['warn: T-1 was not taken from droplet: no developer agent here']);
});

test('offers: Bring here has the machine offer the task to this one, then takes it in; what keeps it there is the error', async () => {
  const s = scene({ 'T-3': { status: 'taken', taskId: 'T-3', goesOn: false } });
  assert.deepEqual(await s.taker.bringHere({ machine: 'droplet', taskId: 'T-3' }), { goesOn: false });
  assert.deepEqual(s.did, ['offer droplet T-3 to laptop', 'take droplet T-3 as laptop']);
  const refused = scene({ 'T-3': { status: 'refused', blocks: [{ code: 'agent_missing', message: 'no developer agent here' }] } });
  await assert.rejects(refused.taker.bringHere({ machine: 'droplet', taskId: 'T-3' }), /no developer agent here/);
  const none = scene({ 'T-3': { status: 'none', reason: 'T-3 is offered to thinkpad, not to laptop' } });
  await assert.rejects(none.taker.bringHere({ machine: 'droplet', taskId: 'T-3' }), /offered to thinkpad/);
});

test('offers: one no longer offered is forgotten, so an offer of it again is taken in again', async () => {
  const s = scene({ 'T-1': new Error('ssh: connection reset') });
  const views = (offeredTo: string | null): MachineView[] => [{ name: 'droplet', ssh: 'box', workspace: '~/app', state: 'connected', error: null, retryAt: null, tasks: [task('T-1', offeredTo)] }];
  s.taker.scan();
  await settle();
  s.set(views(null));
  s.taker.scan();
  s.set(views('laptop'));
  s.taker.scan();
  await settle();
  assert.deepEqual(s.did, ['take droplet T-1 as laptop', 'take droplet T-1 as laptop']);
});
