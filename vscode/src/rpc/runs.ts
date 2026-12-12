// The reviews plugins run by themselves on this machine (prowl's, ccpr's): listed, their logs followed, stopped and
// run again from the Plugins page. core/plugin-runs.ts does it; this only answers the page.
import * as runs from '../../../core/src/plugin-runs';
import type { RpcHandlers } from '../../../core/src/wire';
import type { RpcContext } from './context';

function runsRpc(ctx: Pick<RpcContext, 'confirmRun'>) {
  const processes = runs.machineProcesses;
  return {
    $pluginRuns: () => runs.listRuns({ processes }),
    $pluginRunLog: ({ id, from }: { id: string; from: number | null }) => runs.runLog({ id, from }),
    $stopPluginRun: ({ id }: { id: string }) => runs.stopRun({ id, processes }),
    $runPluginRunAgain: ({ id }: { id: string }) => runs.runAgain({ id, processes, confirm: (q) => ctx.confirmRun(q) }),
    $dismissPluginRun: ({ id }: { id: string }) => runs.dismissRun({ id, processes }),
  } satisfies Partial<RpcHandlers>;
}

export { runsRpc };
