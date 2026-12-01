// What the engine's modules share: the small types and helpers more than one of them reads. Imports no other engine module.
import type { McpServerRef } from './jira-comment';
import type { Limits } from './runner';
import type { StepRef } from './types';

/** The account's latest 5-hour and weekly limits, with when they were seen. */
export type EngineLimits = Limits & { at: number };

/** The answer to a question about a tool call: allowed or denied, with the user's words. */
export interface PermissionAnswer {
  allow: boolean;
  message?: string;
}

/** Whose signs of work a turn is watched by: its session's transcript key, and the step whose questions count as work. */
export interface TurnWatch {
  key: string;
  step: StepRef;
}

/** An MCP server to read tickets with: Atlassian's when there is no API token, Linear's for every Linear issue. */
export type McpIntake = McpServerRef;

/** Whose MCP server reads a ticket. */
export type Tracker = 'atlassian' | 'linear';

/** What the engine's modules need to say to the log. */
export interface Logs {
  log(level: string, message: string, taskId?: string): void;
}

/** What the engine's modules need to tell its listeners. */
export interface Emits {
  emit(event: string, ...args: unknown[]): boolean;
}

export const stepLabel = (s: { agent: string; repo?: string | undefined }): string => (s.repo ? `${s.agent} @ ${s.repo}` : s.agent);

export const transcriptKey = (seq: number, step: { agent: string; repo?: string | undefined }): string => `${String(seq).padStart(4, '0')}-${step.agent}${step.repo ? `-${step.repo.replace(/[^A-Za-z0-9._-]/g, '_')}` : ''}`;

/** The account's window that Claude Code reported as used up and not yet reset: agents started now would fail at once. */
export function usedUpWindow(limits: EngineLimits | null, now: number): string | null {
  if (!limits) return null;
  for (const [label, w] of [['5-hour', limits.fiveHour], ['weekly', limits.sevenDay]] as const) {
    if (w && w.status === 'rejected' && w.resetsAt && w.resetsAt * 1000 > now) return `the account's ${label} limit is used up until ${new Date(w.resetsAt * 1000).toLocaleString()}; resume the task then`;
  }
  return null;
}
