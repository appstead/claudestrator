// Handing a task of this machine's store to another machine, for a host that has the store and the config in hand:
// the repos are placed the way the task has them, and what came of the try is told in one sentence when it did not end
// with the task over there.
import { taskRepos } from './git';
import { sendTask, type Receiver, type SendResult, type SendingStore } from './handoff-send';
import type { StateLayout } from './state';
import type { Config } from './types';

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
