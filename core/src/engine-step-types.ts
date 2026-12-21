// What the phases of an agent's step pass between them: the run of the step, its session, and its report as read.
import type { ClaudeSession, TurnResult } from './runner';
import { workReport, type StageReport } from './prompt';
import type { NextAction, RunAction } from './machine';
import type { Live, TranscriptItem } from './wire';
import type { Config, ProtectedChange, Stage, Step, TaskState, TestBug, WorkReport } from './types';

/** The outputs that are a report on the whole task rather than a change or a verdict. */
export const REPORT_OUTPUTS = new Set(['readiness', 'audit']);

/** What the next run of a step is: it starts, or it runs again after a stop or a reload. */
export type StepNext = RunAction | Extract<NextAction, { kind: 'running' }>;

/**
 * `member`: one of a parallel group, which shows its state next to the others' and is watched on its own;
 * `budgetUsd`: its share of what is left of the budget (the group's members share it).
 */
export interface RunStepOptions {
  member?: boolean;
  budgetUsd?: number | undefined;
}

/** The step's agent as the task runs it. */
export type StepAgent = Config['agents'][string];

/** `blocked`: the agent said it cannot go on; `again`: it runs again at once; `bugs`: they go to the developers first. */
export interface FailOptions {
  blocked?: boolean;
  again?: boolean;
  bugs?: TestBug[];
}

/** A run of an agent's step, as `runStep` works through it: what each of its phases reads and writes. */
export interface StepRun {
  s: TaskState;
  /** The task's state as the step's session starts. */
  state: TaskState;
  taskId: string;
  step: Step;
  stage: Stage;
  config: Config;
  label: string;
  /** The step's transcript key. */
  key: string;
  member: boolean;
  /** Its repo (a per-repo stage), or the repos it works in (a `repos` stage). */
  repoDir: string | undefined;
  workRepos: { name: string; dir: string }[];
  live(l: Live | null): void;
  emitItem(item: TranscriptItem): void;
  fail(error: string, opts?: FailOptions): Promise<unknown>;
  /** The changes to the repos' settings the step made, kept for you. */
  kept(): Promise<ProtectedChange[]>;
}

/** A report that reads as its step's output says. */
export type ReadReport = Extract<StageReport, { ok: true }>;

/** A step's agent session as it runs: the latest turn, the next turn, and a message into it. */
export interface StepSession {
  session: ClaudeSession;
  /** The last turn's result. */
  t: TurnResult;
  /** The agent's next turn; null when the task was stopped meanwhile. */
  turn(): Promise<TurnResult | null>;
  say(text: string): void;
}

/** What a code or tests step says of its work; null for a step of another output. */
export const workOf = (stage: Stage, t: TurnResult): WorkReport | null => (stage.output === 'code' || stage.output === 'tests' ? workReport(t.report, t.structured) : null);

/**
 * Why a code or tests step says it cannot go on (its report's `blocked`), or null: a report that does not read as one
 * says nothing of it.
 */
export function blockedBy({ stage, label }: Pick<StepRun, 'stage' | 'label'>, t: TurnResult): string | null {
  const w = workOf(stage, t);
  return w && w.status === 'blocked' ? `${label} reports it cannot go on${w.blockers.length ? `: ${w.blockers.join('; ')}` : ''}` : null;
}
