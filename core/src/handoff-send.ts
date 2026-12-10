// Handing a stopped task to another machine, from this side, in two phases so that it is never on both machines and
// never on neither. Phase one: the lease of the task is taken (nothing here can run it meanwhile), the intent is
// written, the archive is made and the receiver is asked to take it in. The receiver's answer is the point after which
// the task is the receiver's. Phase two: `handed_off` is written here, after which this log refuses everything. A link
// that drops, or a crash, between the two leaves the intent in the folder, and `reconcileHandoff` asks the receiver
// whether it has the task (settling any import still on its way) and finishes the job one way or the other.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { exportTask } from './handoff-export';
import { clearIntent, readIntent, writeIntent } from './handoff-intent';
import { newHandoffId } from './handoff';
import type { HandoffBlock } from './handoff-check';
import type { ImportResult } from './handoff-import';
import type { TaskRepo } from './git';
import type { StateLayout } from './state';
import type { EventBody, TaskState } from './types';

/** The part of the task store a handoff uses. */
export interface SendingStore {
  dir(taskId: string): string;
  locked<T>(taskId: string, fn: () => Promise<T>): Promise<T>;
  current(taskId: string): Promise<TaskState | null>;
  dispatch(taskId: string, body: EventBody): Promise<{ ok: boolean }>;
  takeLease(taskId: string): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; pid: number }>;
}

/** The machine that takes the task: in practice over ssh, in tests the same process. Either may throw when the link drops. */
export interface Receiver {
  /** Takes in the archive in a folder here. */
  send(archive: string): Promise<ImportResult>;
  /** Whether the task came in, with any import of it that has not finished stopped for good. */
  settle(args: { taskId: string; handoffId: string }): Promise<{ received: boolean }>;
}

export type SendResult =
  | { status: 'handed_off'; handoffId: string; to: string }
  /** Nothing was sent, or the receiver said no: the task is here, as it was. */
  | { status: 'refused'; blocks: HandoffBlock[] }
  /** The receiver was reached after the link dropped and does not have the task: it is here, as it was. */
  | { status: 'abandoned'; reason: string }
  /** Whether the receiver has the task is not known yet: the task stays tied up here until `reconcileHandoff` finds out. */
  | { status: 'pending'; handoffId: string; reason: string };

export interface SendArgs {
  taskId: string;
  store: SendingStore;
  repos: readonly TaskRepo[];
  layout: Pick<StateLayout, 'root'>;
  workspace: string;
  /** This machine as the dashboard names it. */
  machine: string;
  /** The machine receiving, as the dashboard names it. */
  to: string;
  receiver: Receiver;
  now?: () => Date;
}

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const refused = (code: HandoffBlock['code'], message: string): SendResult => ({ status: 'refused', blocks: [{ code, message }] });

/** Phase two: the receiver has the task, so this log says so and the intent is done with. */
async function handedOff({ store, taskId, handoffId, to }: { store: SendingStore; taskId: string; handoffId: string; to: string }): Promise<void> {
  const r = await store.dispatch(taskId, { type: 'handed_off', handoffId, to });
  if (!r.ok) throw new Error(`the task could not be marked as handed to ${to}`);
  await clearIntent(store.dir(taskId));
}

/**
 * The tasks this process is sending now, by folder. Their lease keeps other processes away, not this one (a store takes
 * its own lease again), and asking the receiver about a handoff still on its way stops it there.
 */
const sending = new Set<string>();

export async function sendTask(args: SendArgs): Promise<SendResult> {
  const dir = args.store.dir(args.taskId);
  if (sending.has(dir)) return refused('not_stopped', `task ${args.taskId} is being handed over already`);
  sending.add(dir);
  try {
    return await sendNow(args);
  } finally {
    sending.delete(dir);
  }
}

async function sendNow({ taskId, store, repos, layout, workspace, machine, to, receiver, now }: SendArgs): Promise<SendResult> {
  const lease = await store.takeLease(taskId);
  if (!lease.ok) return refused('not_stopped', `task ${taskId} is being run by process ${lease.pid}; stop it first`);
  try {
    const state = await store.current(taskId);
    if (!state) throw new Error(`no task "${taskId}"`);
    const dir = store.dir(taskId);
    // An earlier try that is not over: it is finished or given up first, never stacked under a new one.
    const earlier = await readIntent(dir);
    if (earlier) return refused('not_stopped', `an earlier handoff of ${taskId} to ${earlier.to} is not settled yet`);

    const handoffId = newHandoffId();
    const out = path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cs-handoff-')), 'archive');
    try {
      // The intent goes down before the archive is made, so no moment exists in which the receiver could have the task with nothing here to say so.
      await writeIntent({ dir, intent: { handoffId, to, at: (now?.() ?? new Date()).toISOString() } });
      const made = await exportTask({ state, repos, tasks: store, layout, workspace, machine, handoffId, out, ...(now && { now }) });
      if (!made.ok) {
        await clearIntent(dir);
        return { status: 'refused', blocks: made.blocks };
      }
      let answer: ImportResult;
      try {
        answer = await receiver.send(out);
      } catch (e) {
        return await afterLostLink({ store, taskId, handoffId, to, receiver, why: reason(e) });
      }
      if (!answer.ok) {
        await clearIntent(dir);
        return { status: 'refused', blocks: answer.blocks };
      }
      try {
        await handedOff({ store, taskId, handoffId, to });
      } catch (e) {
        return { status: 'pending', handoffId, reason: reason(e) };
      }
      return { status: 'handed_off', handoffId, to };
    } finally {
      await fs.promises.rm(path.dirname(out), { recursive: true, force: true });
    }
  } finally {
    await lease.release();
  }
}

/** No answer came: ask the receiver, once, what became of the handoff. */
async function afterLostLink(args: { store: SendingStore; taskId: string; handoffId: string; to: string; receiver: Receiver; why: string }): Promise<Exclude<SendResult, { status: 'refused' }>> {
  const { store, taskId, handoffId, to, receiver, why } = args;
  let received: boolean;
  try {
    received = (await receiver.settle({ taskId, handoffId })).received;
  } catch (e) {
    return { status: 'pending', handoffId, reason: `${why}; and then ${reason(e)}` };
  }
  if (!received) {
    await clearIntent(store.dir(taskId));
    return { status: 'abandoned', reason: why };
  }
  try {
    await handedOff({ store, taskId, handoffId, to });
  } catch (e) {
    return { status: 'pending', handoffId, reason: reason(e) };
  }
  return { status: 'handed_off', handoffId, to };
}

export type ReconcileResult =
  | { status: 'none' }
  | { status: 'handed_off'; handoffId: string; to: string }
  | { status: 'abandoned' }
  | { status: 'pending'; reason: string }
  | { status: 'busy' };

/** Finishes a handoff that was left half done: opening a task that has an intent file calls this. */
export async function reconcileHandoff({ taskId, store, receiver }: { taskId: string; store: SendingStore; receiver: Receiver }): Promise<ReconcileResult> {
  if (sending.has(store.dir(taskId))) return { status: 'busy' };
  const intent = await readIntent(store.dir(taskId));
  if (!intent) return { status: 'none' };
  const lease = await store.takeLease(taskId);
  if (!lease.ok) return { status: 'busy' };
  try {
    const state = await store.current(taskId);
    if (state?.handedOff) {
      await clearIntent(store.dir(taskId));
      return { status: 'handed_off', handoffId: state.handedOff.handoffId, to: state.handedOff.to };
    }
    const r = await afterLostLink({ store, taskId, handoffId: intent.handoffId, to: intent.to, receiver, why: 'a handoff was left half done' });
    if (r.status === 'handed_off') return r;
    if (r.status === 'abandoned') return { status: 'abandoned' };
    return { status: 'pending', reason: r.reason };
  } finally {
    await lease.release();
  }
}
