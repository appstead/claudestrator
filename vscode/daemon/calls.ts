// What an engine answers over its socket, over an Orchestrator: the background engine's (engine.ts) and the desktop
// app's (desktop/src/engine/serve.ts) say the same, apart from settings, which only the background engine takes from a
// window, and drain, which only it does.
import * as os from 'os';
import { engineOps } from '../../core/src/bridge';
import { offerTaskOf } from '../../core/src/handoff-task';
import { DAEMON_PROTOCOL } from '../../core/src/daemon/protocol';
import type { DaemonCalls, DaemonMethod, FromDaemon, HostSettings, Secrets } from '../../core/src/daemon/protocol';
import type { EngineEvent } from '../../core/src/wire';
import type { Orchestrator } from '../src/orchestrator';

export interface CallsArgs {
  /** The orchestrator, started on first use. */
  orchestrator: () => Promise<Orchestrator>;
  /** The orchestrator once it has started; before, no agent asks anything. */
  started: () => Orchestrator | null;
  version: string;
  clients: () => number;
  draining: () => boolean;
  /** Takes no new task from now on; null for an engine that does not drain (the desktop app quits when you quit it). */
  drain: (() => void) | null;
  /** A window's new settings and secrets; null for an engine with settings of its own (the desktop app). */
  settings: ((settings: HostSettings, secrets: Secrets) => Promise<void>) | null;
}

const refuse = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** The tasks an orchestrator runs now, in all its engines. */
export const runningIn = (orch: Orchestrator | null): string[] => (orch ? orch.engines().flatMap((e) => [...e.running]) : []);

export function engineCalls(a: CallsArgs): <M extends DaemonMethod>(method: M, params: DaemonCalls[M]['params']) => Promise<DaemonCalls[M]['value']> {
  const notDraining = (): void => {
    if (a.draining()) throw refuse('draining', 'this engine is draining: a newer one takes new tasks');
  };
  /** The bridge's operations over this engine; `ready`: after the health checks, for what runs an agent. */
  const ops = async ({ ready }: { ready: boolean }) => {
    const orch = await a.orchestrator();
    if (ready) await orch.health.ensureReady();
    return engineOps(() => orch.engine);
  };
  const call = async (method: DaemonMethod, params: DaemonCalls[DaemonMethod]['params']): Promise<unknown> => {
    switch (method) {
      case 'launch': {
        notDraining();
        const orch = await a.orchestrator();
        await orch.health.ensureReady();
        orch.engine!.runHere((params as DaemonCalls['launch']['params']).taskId);
        return null;
      }
      case 'message': {
        const { taskId, ...message } = params as DaemonCalls['message']['params'];
        const orch = await a.orchestrator();
        (orch.engineOf(taskId) ?? orch.engine!).sendMessage(taskId, message);
        return null;
      }
      case 'permissions':
        return a.started()?.pendingPermissions() ?? [];
      case 'permissionReply': {
        const { requestId, allow, message } = params as DaemonCalls['permissionReply']['params'];
        return a.started()?.permissionReply({ requestId, allow, message }) ?? false;
      }
      case 'awake': {
        const { taskId, minutes } = params as DaemonCalls['awake']['params'];
        const orch = await a.orchestrator();
        await orch.health.ensureReady();
        if (minutes === 0) orch.health.keepAwake.drop(taskId);
        else orch.health.keepAwake.want(taskId, minutes);
        return null;
      }
      case 'settings': {
        if (!a.settings) throw refuse('own_settings', 'this engine keeps settings of its own');
        const { settings, secrets } = params as DaemonCalls['settings']['params'];
        await a.settings(settings, secrets);
        return null;
      }
      case 'status':
        return { pid: process.pid, version: a.version, protocol: DAEMON_PROTOCOL, running: runningIn(a.started()), clients: a.clients(), draining: a.draining() };
      case 'drain':
        if (!a.drain) throw refuse('no_drain', 'this engine is the Claudestrator app: it ends when you quit it');
        a.drain();
        return null;
      // The bridge's operations, as the MCP bridge of a window does them: over this engine.
      case 'scenarios':
        return (await ops({ ready: false })).scenarios();
      case 'tasks':
        return (await ops({ ready: false })).tasks();
      case 'task':
        return (await ops({ ready: false })).task((params as DaemonCalls['task']['params']).taskId);
      case 'start':
        notDraining();
        return (await ops({ ready: true })).start(params as DaemonCalls['start']['params']);
      case 'answer':
        await (await ops({ ready: true })).answer(params as DaemonCalls['answer']['params']);
        return null;
      case 'stop':
        await (await ops({ ready: false })).stop((params as DaemonCalls['stop']['params']).taskId);
        return null;
      case 'resume':
        await (await ops({ ready: true })).resume((params as DaemonCalls['resume']['params']).taskId);
        return null;
      case 'offer': {
        const { taskId, to } = params as DaemonCalls['offer']['params'];
        const orch = await a.orchestrator();
        return offerTaskOf({ engine: orch.engineOf(taskId) ?? orch.engine!, taskId, to, machine: os.hostname() });
      }
      case 'wait':
        return (await ops({ ready: false })).wait(params as DaemonCalls['wait']['params']);
      default: {
        const unknown: never = method;
        throw new Error(`unknown method ${String(unknown)}`);
      }
    }
  };
  return async (method, params) => (await call(method, params as never)) as never;
}

/** What the clients hear of an engine event: its agents' questions, a task that needs you or is done, a log line. */
export function pushOf(e: EngineEvent): FromDaemon | null {
  switch (e.name) {
    case 'permission':
      return { type: 'permission', request: e.data };
    case 'permissionDone':
      return { type: 'permissionDone', requestId: e.data };
    case 'checkpoint':
    case 'finished':
      return { type: e.name, taskId: e.data.taskId };
    case 'log': {
      const level = e.data.level === 'error' || e.data.level === 'warn' ? e.data.level : 'info';
      return { type: 'log', level, message: e.data.message, ...(e.data.taskId && { taskId: e.data.taskId }) };
    }
    default:
      // What an agent does now, and its output, the clients read from the task's files.
      return null;
  }
}
