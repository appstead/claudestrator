// The agent sessions a task runs: their output on its way to the page and the transcript, the turns they take (and the
// stall watch over them), the engine's own short helper sessions, and how each session is recorded when it ends.
import type { ClaudeRunner, ClaudeSession, SessionRequest, TurnResult } from './runner';
import { sameStep } from './machine';
import type { HookServer } from './hookserver';
import type { HelperSession } from './jira-comment';
import type { LiveTracker } from './live';
import type { TaskService } from './store';
import { EngineError } from './errors';
import type { AgentMessage, PermissionRequest, TranscriptItem } from './wire';
import type { AgentStoppedPayload, Config } from './types';
import type { AgentSettingsArgs } from './engine-sandbox';
import type { Emits, Logs, TurnWatch } from './engine-shared';

/** What a session reports about itself when it ends. */
interface SessionUsage {
  model?: string | undefined;
  effort?: string | null | undefined;
  ctxPct?: number | undefined;
  tokens?: number | undefined;
}

export interface ProgressArgs {
  agent: string;
  transcript: string;
  cwd: string;
  onOutput(item: TranscriptItem): void;
}

export interface RecordStoppedArgs {
  taskId: string;
  agent: string;
  session: ClaudeSession;
  t: TurnResult;
  cwd: string;
  transcript: string;
  /** How many files it wrote. */
  files?: number;
}

/** What the sessions read of the engine. */
export interface SessionsContext extends Logs, Emits {
  readonly workspace: string;
  readonly svc: TaskService;
  readonly hooks: HookServer;
  readonly runner: Pick<ClaudeRunner, 'start'>;
  readonly tracker: LiveTracker;
  /** How long an agent may show no sign of work before it is stopped. */
  readonly stallMs: number;
  /** The agent sessions each task runs now: one, or one per member of a parallel group. */
  readonly sessions: Map<string, ClaudeSession[]>;
  config(): Promise<Config>;
  agentSettings(args: AgentSettingsArgs): Record<string, unknown>;
  agentEnv(hookEnv: Record<string, string>, config: Config, sandbox?: boolean): Record<string, string>;
  pendingPermissions(taskId?: string): PermissionRequest[];
}

interface TurnOfArgs {
  taskId: string;
  session: Pick<ClaudeSession, 'turn' | 'interrupt'>;
  by: TurnWatch;
}

interface WatchTurnArgs {
  taskId: string;
  session: Pick<ClaudeSession, 'turn' | 'interrupt'>;
  by: TurnWatch;
}

export class Turns {
  constructor(private readonly ctx: SessionsContext) {}

  /**
   * The guard's server, started with the first agent rather than with VS Code: a window that runs none opens no port,
   * and one that could not start (a port refused once) is tried again here instead of failing every task until a reload.
   */
  async guardListening(): Promise<void> {
    try {
      await this.ctx.hooks.listen();
    } catch (e) {
      throw new EngineError('guard_unavailable', `the guard server could not start, so no agent may run: ${(e as Error).message}`);
    }
  }

  /** Streams an agent session's output to the UI and its transcript. */
  emitter(taskId: string, key: string): (item: TranscriptItem) => void {
    return (item) => {
      const t = Date.now();
      this.ctx.tracker.output({ taskId, key, item, at: t });
      const stamped = { ...item, t };
      if (item.type !== 'usage' && item.type !== 'text_delta' && item.type !== 'thinking') this.ctx.svc.appendTranscript({ taskId, key, item: stamped });
      this.ctx.emit('output', { taskId, key, item: stamped });
    };
  }

  /**
   * A session's hooks that record its running totals as it goes: its id once it starts (where `claude --resume` finds
   * it) and its cost after each turn. A session that never ends (VS Code closed, the host crashed) still counts against
   * the budget, and can still be resumed.
   */
  progress(taskId: string, { agent, transcript, cwd, onOutput }: ProgressArgs): Pick<SessionRequest, 'transcript' | 'onOutput' | 'onSession'> {
    let sessionId: string | undefined;
    let configDir: string | undefined;
    const record = (payload: AgentStoppedPayload): void =>
      void this.ctx.svc
        .record(taskId, { type: 'agent_progress', agent, payload: { ...payload, cwd, transcript, ...(configDir && { configDir }) } })
        .catch((e: Error) => this.ctx.log('warn', `${agent}: its progress could not be recorded (${e.message})`, taskId));
    return {
      transcript,
      onSession: (id, _model, dir) => {
        sessionId = id;
        configDir = dir;
        record({ sessionId: id, costUsd: 0, turns: 0 });
      },
      onOutput: (item) => {
        onOutput(item);
        if (item.type === 'turn_end' && sessionId) record({ sessionId, costUsd: Number(item.costUsd) || 0, turns: Number(item.turns) || 0 });
      },
    };
  }

  /**
   * The agent's next turn. An agent that shows no sign of work for `stallMs` (a question waiting for you does not
   * count) is interrupted, and the turn fails with that reason: a hung MCP server or network never keeps a task
   * "working" forever.
   */
  async turnOf({ taskId, session, by }: TurnOfArgs): Promise<TurnResult> {
    this.ctx.tracker.touch({ taskId, key: by.key });
    this.ctx.tracker.turnStarted(taskId, by.key);
    try {
      return await this.watchTurn({ taskId, session, by });
    } finally {
      this.ctx.tracker.turnEnded(taskId, by.key);
    }
  }

  /**
   * Only the session's own signs of work count (`by`): another member of its parallel group, or another task, working
   * meanwhile does not keep a hung one going. A question of its own step waiting for you counts as work.
   */
  async watchTurn({ taskId, session, by }: WatchTurnArgs): Promise<TurnResult> {
    let timer: NodeJS.Timeout | undefined;
    const every = Math.max(50, Math.min(30000, Math.floor(this.ctx.stallMs / 4)));
    const stalled = new Promise<true>((resolve) => {
      const check = (): void => {
        if (this.ctx.pendingPermissions(taskId).some((p) => sameStep(p, by.step))) this.ctx.tracker.touch({ taskId, key: by.key });
        if (Date.now() - (this.ctx.tracker.lastActivity(taskId, by.key) ?? 0) >= this.ctx.stallMs) return resolve(true);
        timer = setTimeout(check, every);
      };
      timer = setTimeout(check, every);
    });
    const turn = session.turn();
    try {
      const first = await Promise.race([turn, stalled]);
      if (first !== true) return first;
    } finally {
      clearTimeout(timer);
    }
    const minutes = Math.max(1, Math.round(this.ctx.stallMs / 60000));
    this.ctx.log('warn', `The agent showed no sign of work for ${minutes} min; stopping it`, taskId);
    await session.interrupt();
    const t = await turn;
    return { ...t, ok: false, error: `the agent showed no sign of work for ${minutes} min and was stopped (a hung tool, MCP server or network?)` };
  }

  /**
   * A short session of the engine's own (reading a ticket, posting a comment): in the workspace, writing nowhere, every
   * tool call put to `decide`. `end` lets its guard go, records how it ended (its cost, where to resume it) and waits
   * for its transcript.
   */
  async helperSession({ taskId, agent, prompt, label, transcript, decide, onOutput }: HelperSession): Promise<{ session: ClaudeSession; end(t: TurnResult): Promise<void> }> {
    await this.guardListening();
    const hook = this.ctx.hooks.register(decide);
    let session: ClaudeSession;
    try {
      const config = await this.ctx.config();
      session = await this.ctx.runner.start({ agent, prompt, cwd: this.ctx.workspace, settings: this.ctx.agentSettings({ writeRoots: [], cwd: this.ctx.workspace, config }), additionalDirectories: [], env: this.ctx.agentEnv(hook.env, config), name: `claudestrator ${taskId} · ${label}`, ...this.progress(taskId, { agent: agent.name, transcript, cwd: this.ctx.workspace, onOutput }) });
    } catch (e) {
      this.ctx.hooks.unregister(hook.token);
      throw e;
    }
    return {
      session,
      end: async (t) => {
        this.ctx.hooks.unregister(hook.token);
        await this.recordStopped({ taskId, agent: agent.name, session, t, cwd: this.ctx.workspace, transcript });
      },
    };
  }

  /** Records how an agent's session ended (its cost, turns, where to resume it, what it ran with), once its transcript is written. */
  async recordStopped({ taskId, agent, session, t, cwd, transcript, files }: RecordStoppedArgs): Promise<void> {
    const u: SessionUsage = session.usage ? session.usage() : {};
    await this.ctx.svc.record(taskId, {
      type: 'agent_stopped',
      agent,
      payload: {
        costUsd: t.costUsd || session.costUsd || 0,
        turns: t.turns || session.turns || 0,
        sessionId: t.sessionId || session.sessionId,
        cwd,
        ...(session.configDir && { configDir: session.configDir }),
        transcript,
        ...(u.model && { model: u.model }),
        ...(u.effort && { effort: u.effort }),
        ...(u.ctxPct !== undefined && { ctxPct: u.ctxPct }),
        ...(u.tokens && { tokens: u.tokens }),
        ...(files && { files }),
      },
    });
    await this.ctx.svc.flushTranscripts();
  }

  addSession(taskId: string, session: ClaudeSession): void {
    this.ctx.sessions.set(taskId, [...(this.ctx.sessions.get(taskId) ?? []), session]);
  }

  dropSession(taskId: string, session: ClaudeSession): void {
    const left = (this.ctx.sessions.get(taskId) ?? []).filter((x) => x !== session);
    if (left.length) this.ctx.sessions.set(taskId, left);
    else this.ctx.sessions.delete(taskId);
  }

  /** A message for the agent whose transcript is `key`; without one, for every agent of the task working now. */
  sendMessage(taskId: string, { text, key }: AgentMessage): void {
    const sessions = this.ctx.sessions.get(taskId) ?? [];
    if (!sessions.length) throw new EngineError('no_agent', 'No agent is running for this task right now');
    const working = this.ctx.tracker.inTurn(taskId).filter((k) => key === undefined || k === key);
    const to = sessions.filter((s) => working.includes(s.req.transcript ?? ''));
    if (!to.length) throw new EngineError('agent_busy', 'The agent is not working right now (its checks run, or its report is read); send it once it works again');
    for (const session of to) session.send(text);
  }
}
