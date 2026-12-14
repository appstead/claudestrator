// A task offered back to a machine that cannot be reached from here (a laptop behind its router), which takes it when it
// next reaches this one. Phase one is the send's (handoff-send.ts): the intent goes down, so nothing here runs the task
// meanwhile, and the archive is made, kept in `<state>/outbox/<task>/` with what was offered. The taker fetches it over
// its own ssh link, takes it in, and says so (`finishOffer`): the task is handed off here, or kept, and the offer goes.
import * as fs from 'fs';
import * as path from 'path';
import { writeAtomic } from './files';
import { exportTask } from './handoff-export';
import { HANDOFF_ID, newHandoffId } from './handoff';
import { clearIntent, readIntent, writeIntent } from './handoff-intent';
import type { HandoffBlock } from './handoff-check';
import type { SendingStore } from './handoff-send';
import type { TaskRepo } from './git';
import type { StateLayout } from './state';

export interface Offer {
  handoffId: string;
  /** The machine it is offered to, as that one names itself. */
  to: string;
  /** It ran, or waited for an answer, when it was stopped to be offered: it goes on once taken. */
  goesOn: boolean;
  at: string;
}

export type OfferResult = { status: 'offered'; offer: Offer } | { status: 'refused'; blocks: HandoffBlock[] };

const OFFER_FILE = 'offer.json';
const outboxOf = (layout: Pick<StateLayout, 'root'>, taskId: string): string => path.join(layout.root, 'outbox', taskId);
/** The archive of an offer: what the taker fetches. */
export const offerArchive = (layout: Pick<StateLayout, 'root'>, taskId: string): string => path.join(outboxOf(layout, taskId), 'archive');

function parseOffer(text: string): Offer | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const { handoffId, to, goesOn, at } = raw as Record<string, unknown>;
  if (typeof handoffId !== 'string' || !HANDOFF_ID.test(handoffId) || typeof to !== 'string' || !to || typeof goesOn !== 'boolean' || typeof at !== 'string') return null;
  return { handoffId, to, goesOn, at };
}

/** The offer of a task, while its archive is there to fetch; null when there is none. */
export async function readOffer({ layout, taskId }: { layout: Pick<StateLayout, 'root'>; taskId: string }): Promise<Offer | null> {
  const text = await fs.promises.readFile(path.join(outboxOf(layout, taskId), OFFER_FILE), 'utf8').catch(() => null);
  return text === null ? null : parseOffer(text);
}

export interface OfferArgs {
  taskId: string;
  store: SendingStore;
  repos: readonly TaskRepo[];
  layout: Pick<StateLayout, 'root'>;
  workspace: string;
  /** This machine as the taker names it. */
  machine: string;
  to: string;
  goesOn: boolean;
  now?: () => Date;
}

/** Offers a stopped task to `to`. Offered to it already: the same offer again, so a second try takes the same archive. */
export async function offerTask({ taskId, store, repos, layout, workspace, machine, to, goesOn, now = () => new Date() }: OfferArgs): Promise<OfferResult> {
  const refused = (message: string): OfferResult => ({ status: 'refused', blocks: [{ code: 'not_stopped', message }] });
  const lease = await store.takeLease(taskId);
  if (!lease.ok) return refused(`task ${taskId} is being run by process ${lease.pid}; stop it first`);
  try {
    const dir = store.dir(taskId);
    const earlier = await readIntent(dir);
    if (earlier) {
      const offered = await readOffer({ layout, taskId });
      if (offered && offered.to === to && offered.handoffId === earlier.handoffId) return { status: 'offered', offer: offered };
      return refused(`an earlier handoff of ${taskId} to ${earlier.to} is not settled yet`);
    }
    const state = await store.current(taskId);
    if (!state) throw new Error(`no task "${taskId}"`);
    const offer: Offer = { handoffId: newHandoffId(), to, goesOn, at: now().toISOString() };
    const box = outboxOf(layout, taskId);
    await fs.promises.rm(box, { recursive: true, force: true });
    await fs.promises.mkdir(box, { recursive: true, mode: 0o700 });
    await writeIntent({ dir, intent: { handoffId: offer.handoffId, to, at: offer.at } });
    const made = await exportTask({ state, repos, tasks: store, layout, workspace, machine, handoffId: offer.handoffId, out: offerArchive(layout, taskId), now });
    if (!made.ok) {
      await clearIntent(dir);
      await fs.promises.rm(box, { recursive: true, force: true });
      return { status: 'refused', blocks: made.blocks };
    }
    // Written last: an offer that is there has its archive whole.
    await writeAtomic(path.join(box, OFFER_FILE), `${JSON.stringify(offer)}\n`, { mode: 0o600 });
    return { status: 'offered', offer };
  } finally {
    await lease.release();
  }
}

/**
 * What the taker says of an offer: it has the task (handed off here), or it would not take it (the task stays here,
 * stopped). Said again after a lost reply, it finds the task handed off already.
 */
export async function finishOffer({ store, layout, taskId, handoffId, received }: { store: SendingStore; layout: Pick<StateLayout, 'root'>; taskId: string; handoffId: string; received: boolean }): Promise<{ handedOff: boolean }> {
  const lease = await store.takeLease(taskId);
  if (!lease.ok) throw new Error(`task ${taskId} is being run by process ${lease.pid}`);
  try {
    const offer = await readOffer({ layout, taskId });
    if (!offer || offer.handoffId !== handoffId) {
      const state = await store.current(taskId);
      if (state?.handedOff?.handoffId === handoffId) return { handedOff: true };
      throw new Error(`${taskId} has no offer ${handoffId}`);
    }
    if (received) {
      const r = await store.dispatch(taskId, { type: 'handed_off', handoffId, to: offer.to });
      if (!r.ok) throw new Error(`the task could not be marked as handed to ${offer.to}`);
    }
    await clearIntent(store.dir(taskId));
    await fs.promises.rm(outboxOf(layout, taskId), { recursive: true, force: true });
    return { handedOff: received };
  } finally {
    await lease.release();
  }
}
