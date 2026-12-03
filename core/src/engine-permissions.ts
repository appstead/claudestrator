// What an agent session may do, as the engine decides it: the policy for a tool call (tool-policy.ts), and the
// questions put to the user when "Ask me" is on.
import * as crypto from 'crypto';
import { HOOK_TIMEOUT_S, type Decision, type ToolCall } from './hookserver';
import { sameStep } from './machine';
import { checkToolCall, summarizeInput, type Propose } from './tool-policy';
import type { TaskService } from './store';
import type { LiveTracker } from './live';
import type { Live, PermissionRequest, TranscriptItem } from './wire';
import type { Config, Step, StepRef } from './types';
import { stepLabel, type Emits, type Logs, type PermissionAnswer } from './engine-shared';
import type { StateLayout } from './state';

/** An "Ask me" question gets this long, a little less than Claude Code waits for the guard (HOOK_TIMEOUT_S). */
const PERMISSION_TIMEOUT_MS = (HOOK_TIMEOUT_S - 30) * 1000;

export interface DecideArgs {
  taskId: string;
  step: Step;
  writeRoots?: string[];
  runsOutside?: string[];
  webHosts?: string[];
  config: Config;
  call: ToolCall;
  emitItem: (item: TranscriptItem) => void;
  /** Keeps a file tool's change to the repo's settings (`outside`) for the user; false when it cannot be read as one. */
  propose?: Propose | undefined;
}

/** A question waiting for the user: what was asked, how to answer it, and its timeout. */
export interface PendingPermission {
  request: PermissionRequest;
  resolve: (a: PermissionAnswer) => void;
  timer: NodeJS.Timeout;
}

/** What the permission policy reads of the engine. */
export interface PermissionsContext extends Logs, Emits {
  readonly workspace: string;
  readonly layout: StateLayout;
  readonly home: string | undefined;
  readonly svc: TaskService;
  readonly tracker: LiveTracker;
  /** The open questions, by request id. */
  readonly permissions: Map<string, PendingPermission>;
  askPermissions(): boolean;
  live(taskId: string): Live | null;
}

interface ReplyArgs {
  requestId: string;
  allow: boolean;
  message?: string | undefined;
}

interface DenyArgs {
  taskId: string;
  message: string;
  step?: StepRef | undefined;
}

export class Permissions {
  constructor(private readonly ctx: PermissionsContext) {}

  /**
   * The permission policy of an agent session (tool-policy.ts): the Bash guard, writes only inside the stage's repos,
   * MCP and web tools as the agent's tools name them; then, with "Ask me" on, you.
   */
  async decide({ taskId, step, writeRoots = [], runsOutside = [], webHosts = [], config, call, emitItem, propose }: DecideArgs): Promise<Decision> {
    const { ctx } = this;
    const { tool, input } = call;
    const blocked = (reason: string): Decision => {
      emitItem({ type: 'blocked', tool, reason, input: summarizeInput(tool, input) });
      ctx.log('info', `${stepLabel(step)}: ${tool} blocked: ${reason}`, taskId);
      return { allow: false, reason: `Claudestrator: ${reason}` };
    };
    // A stopped task's agent is being interrupted: what it still asks for does not run.
    if ((await ctx.svc.exists(taskId)) && (await ctx.svc.state(taskId)).status === 'stopped') return blocked('the task was stopped');
    const verdict = await checkToolCall({ workspace: ctx.workspace, layout: ctx.layout, home: ctx.home, taskId, step, config, call, writeRoots, runsOutside, webHosts, propose });
    if (!verdict.allow) return blocked(verdict.reason);
    if (!verdict.ask || !ctx.askPermissions()) return { allow: true };
    const answer = await this.ask(taskId, step, call);
    return answer.allow ? { allow: true } : { allow: false, reason: answer.message || 'denied by the user' };
  }

  /**
   * Puts a tool call to you, and waits for your answer: denied unanswered before Claude Code gives up on the guard. The
   * step's live line says it asks meanwhile, and goes back to what it said, unless the step moved on since.
   */
  async ask(taskId: string, step: Step, { tool, input }: ToolCall): Promise<PermissionAnswer> {
    const { ctx } = this;
    const requestId = crypto.randomUUID();
    const request: PermissionRequest = { requestId, taskId, agent: step.agent, ...(step.repo && { repo: step.repo }), tool, input: summarizeInput(tool, input), at: Date.now() };
    // A member of a parallel group says it on its own line; the others' stay.
    const label = stepLabel(step);
    const member = ctx.tracker.hasMember(taskId, label);
    const prev = member ? ctx.tracker.member(taskId, label) : ctx.live(taskId);
    const asking: Live = { ...(prev || {}), phase: 'permission', step, text: `${label} asks to use ${tool}` };
    if (member) ctx.tracker.setMember({ taskId, member: label, live: asking });
    else ctx.tracker.set(taskId, asking);
    ctx.emit('changed', taskId);
    const answer = await new Promise<PermissionAnswer>((resolve) => {
      const timer = setTimeout(() => this.reply({ requestId, allow: false, message: `no answer in ${Math.round(PERMISSION_TIMEOUT_MS / 60000)} minutes` }), PERMISSION_TIMEOUT_MS);
      timer.unref();
      ctx.permissions.set(requestId, { request, resolve, timer });
      ctx.emit('permission', request);
    });
    // Only the line this question set goes back: a step that moved on meanwhile keeps its own.
    const now = member ? ctx.tracker.member(taskId, label) : ctx.live(taskId);
    if (prev && now && now.phase === 'permission' && now.text === asking.text) {
      if (member) ctx.tracker.setMember({ taskId, member: label, live: prev });
      else ctx.tracker.set(taskId, prev);
    }
    return answer;
  }

  pending(taskId?: string): PermissionRequest[] {
    return [...this.ctx.permissions.values()].map((p) => p.request).filter((r) => !taskId || r.taskId === taskId);
  }

  reply({ requestId, allow, message }: ReplyArgs): boolean {
    const p = this.ctx.permissions.get(requestId);
    if (!p) return false;
    this.ctx.permissions.delete(requestId);
    clearTimeout(p.timer);
    p.resolve({ allow, ...(message && { message }) });
    this.ctx.emit('permissionDone', requestId);
    return true;
  }

  /** Refuses the task's open questions about a tool: of one step (its session ended), or all of them. */
  deny({ taskId, message, step }: DenyArgs): void {
    for (const [id, p] of this.ctx.permissions) if (p.request.taskId === taskId && (!step || sameStep(p.request, step))) this.reply({ requestId: id, allow: false, message });
  }
}
