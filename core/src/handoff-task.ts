// Handing a task of this machine's store to another machine, for a host that has the store and the config in hand:
// the repos are placed the way the task has them, and what came of the try is told in one sentence when it did not end
// with the task over there.
import { taskRepos } from './git';
import { sendTask, type Receiver, type SendResult, type SendingStore } from './handoff-send';
import type { StateLayout } from './state';
import type { Config, TaskState } from './types';
import type { Moved } from './wire';

export interface HandOverArgs {
  taskId: string;
  store: SendingStore;
  config: Pick<Config, 'repos' | 'baseBranch'>;
  layout: StateLayout;
  workspace: string;
  /** This machine as the other names it. */
  machine: string;
  /** The machine receiving, as the dashboard names it. */
  to: string;
  receiver: Receiver;
}

export async function handOverTask({ taskId, store, config, layout, workspace, machine, to, receiver }: HandOverArgs): Promise<SendResult> {
  const state = await store.current(taskId);
  if (!state) throw new Error(`no task "${taskId}"`);
  const repos = taskRepos({ workspace, layout, state, config, names: state.repos.map((r) => r.name) });
  return sendTask({ taskId, store, repos, layout, workspace, machine, to, receiver });
}

/** The engine that has the task here, as far as moving it goes. */
export interface MovingEngine {
  svc: { state(taskId: string): Promise<Pick<TaskState, 'status'>>; runsElsewhere(taskId: string): Promise<number | null> };
  isRunning(taskId: string): boolean;
  stop(taskId: string, reason?: string): Promise<void>;
  /** Once its run here has ended. */
  settled(taskId: string): Promise<void>;
  resume(taskId: string): Promise<void>;
}

export interface MoveArgs {
  taskId: string;
  engine: MovingEngine;
  to: string;
  send: () => Promise<SendResult>;
  /** Has the task go on over there. */
  resumeThere: () => Promise<void>;
  /** How long a run (here, in another window or in the background engine) may take to end after the stop. */
  endMs?: number;
}

const END_MS = 30_000;
const POLL_MS = 200;

/** Whether nothing runs the task any more, here or in another process, within `endMs`. */
async function ended({ taskId, engine, endMs }: { taskId: string; engine: MovingEngine; endMs: number }): Promise<boolean> {
  const until = Date.now() + endMs;
  await engine.settled(taskId);
  for (;;) {
    if (!engine.isRunning(taskId) && (await engine.svc.runsElsewhere(taskId)) === null) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/**
 * Hands over a task at whatever it is doing: it is stopped here first, and one that ran, or waited for your answer, goes
 * on over there. One the other machine does not take goes on here. Throws why when the task is not over there.
 */
export async function moveTask({ taskId, engine, to, send, resumeThere, endMs = END_MS }: MoveArgs): Promise<Moved> {
  const { status } = await engine.svc.state(taskId);
  const going = status === 'waiting' || (status === 'active' && (engine.isRunning(taskId) || (await engine.svc.runsElsewhere(taskId)) !== null));
  if (status === 'active' || status === 'waiting') await engine.stop(taskId, `to hand it to ${to}`);
  if (!(await ended({ taskId, engine, endMs }))) throw new Error(`${taskId} was stopped to hand it to ${to}, but its step has not ended yet: hand it over again in a moment, or resume it here`);

  const goOnHere = async (): Promise<void> => {
    if (going && (await engine.svc.state(taskId)).status === 'stopped') await engine.resume(taskId);
  };
  let result: SendResult;
  try {
    result = await send();
  } catch (e) {
    // What went wrong is the answer, also when the task cannot go on here either.
    await goOnHere().catch(() => undefined);
    throw e;
  }
  const failed = sendFailure({ result, to });
  if (failed) {
    // Pending: the other machine may have it, and a run here would make two.
    if (result.status !== 'pending') await goOnHere();
    throw new Error(failed);
  }
  if (!going) return { goesOn: false, problem: null };
  try {
    await resumeThere();
    return { goesOn: true, problem: null };
  } catch (e) {
    return { goesOn: false, problem: (e as Error).message };
  }
}

/** Why the task is not over there, for whoever asked; null when it is. */
export function sendFailure({ result, to }: { result: SendResult; to: string }): string | null {
  switch (result.status) {
    case 'handed_off':
      return null;
    case 'refused':
      return result.blocks.map((b) => b.message).join('\n');
    case 'abandoned':
      return `${to} did not take the task (${result.reason}); it is here, as it was`;
    case 'pending':
      return `The link to ${to} dropped, and it is not known whether the task arrived (${result.reason}). Open the task again, or hand it over again, to find out.`;
    default: {
      const unknown: never = result;
      throw new Error(`unexpected ${JSON.stringify(unknown)}`);
    }
  }
}
