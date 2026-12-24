// What the host and the page say about tasks (wire.ts): a task in a list, one task on its screen, what a new one starts
// from. Types only, like wire.ts: the page reads them too.
import type { SecretFinding } from './secrets';
import type {
  Answer,
  AuditFinding,
  Checkpoint,
  Criterion,
  Effort,
  Finding,
  Gap,
  GatesStatus,
  GitMode,
  Output,
  Pipeline,
  PlanMeta,
  Readiness,
  ReadinessVerdict,
  Runs,
  Scope,
  Source,
  SpecLink,
  Step,
  StoredPipeline,
  TaskGroup,
  TaskInstruction,
  LeftToUser,
} from './types';
import type { Chip } from './pipeline';
import type { FlowItem } from './flow';
import type { TermSession } from './terminals';
import type { Reason } from './explain';
import type { GateResult } from './wire-config';

// ---------- tasks in lists ----------

/**
 * Why a repo was not ready: no git repository where it was looked for, its task branch holds another task's work, a
 * worktree's folder is taken, or the checkout branch mode would switch has uncommitted changes.
 */
export type BlockedKind = 'not_repo' | 'branch_taken' | 'folder_taken' | 'dirty';

/** A repo that was not ready for a task, and why. */
export interface BlockedRepo {
  kind: BlockedKind;
  repo: string;
  dir: string;
  problem: string;
  files?: string[];
}

/** Why a task's last run failed. */
export interface TaskError {
  code?: string;
  message: string | undefined;
  blocked?: BlockedRepo[];
  at?: string;
}

/** What the engine is doing for a task right now. */
export interface Live {
  phase: string;
  text: string;
  step?: Step;
  key?: string;
  since?: number | undefined;
}

export interface PermissionRequest {
  requestId: string;
  taskId: string;
  agent: string;
  repo?: string;
  tool: string;
  input: unknown;
  at: number;
}

export interface Status {
  key: string;
  label: string;
  tone: string;
  group: string;
  /** Whether Resume runs it from where it is (stopped, failed, interrupted or ready). */
  resumable: boolean;
}

export interface TaskSource {
  kind: string;
  label: string;
  url?: string | undefined;
}

/** A compact task card for lists and the tree. A card of an unreadable task carries only what the catch-all branch of `summary` sets. */
export interface Card {
  taskId: string;
  title: string;
  /** The machine it was received from, while it is here: "Return" sends it back there. */
  cameFrom?: string;
  /** On its way to that machine (handed or offered over, not settled yet): nothing runs it here meanwhile. */
  handingTo?: string;
  source: TaskSource | null;
  scenario: string;
  scenarioLabel?: string;
  group?: TaskGroup;
  result?: { kind: string; verdict?: string; met?: number; total?: number; counts?: Record<string, number> };
  status: Status;
  checkpoint: { id: string; title: string | undefined; hint: string | undefined } | null;
  live: Live | null;
  error: TaskError | null | undefined;
  /** What its run waits for in the queue (status `queued`): the task that holds its checkouts, or the cap. */
  queued?: string;
  stopReason: string | undefined;
  /** It finished since you last opened it: its result is new to you. */
  unseen: boolean;
  round: number;
  maxRounds: number;
  phase: string;
  outcome: string | undefined;
  prs: Record<string, string>;
  branch: string | null;
  repos: string[];
  cost: number;
  createdAt: string;
  updatedAt: string;
  progress: { done: number; total: number };
  mini: { kind: string; agent: string | undefined; repo: string | undefined; label: string | undefined; status: string; round?: number; findings?: number; startedAt?: string }[];
}

// ---------- one task ----------

/** One line of an agent's live output, as the runner emits it and the transcript file keeps it. */
export interface UsageItem {
  type: 'usage';
  t?: number;
  model: string | undefined;
  effort: string | null | undefined;
  ctxTokens: number;
  ctxWindow?: number;
  ctxPct?: number;
  tokens: number;
  costUsd: number;
}

export type TranscriptItem = (
  | { type: 'prompt'; text: string }
  | { type: 'text'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking' }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; isError: boolean; text: string }
  | { type: 'blocked'; tool: string; reason: string; input?: unknown }
  | { type: 'user'; text: string; from?: string | undefined }
  | { type: 'gates'; status: GatesStatus; attempt: number; summary: string; results?: Pick<GateResult, 'gate' | 'status' | 'ms'>[] }
  | { type: 'turn_end'; ok: boolean; costUsd: number; turns: number }
  | UsageItem
) & { t?: number };

/** One row of a task's timeline. Which fields are set depends on `kind`. */
export interface StepItem {
  kind: string;
  status: string;
  key?: string;
  id?: string;
  label?: string;
  agent?: string;
  repo?: string | undefined;
  round?: number;
  mode?: string;
  allRepos?: boolean;
  perRepo?: boolean;
  startedAt?: string;
  endedAt?: string;
  artifact?: string;
  gates?: string | undefined;
  verdict?: { status: string; findings: number; blocking: number };
  readiness?: { verdict: string; met: number; total: number };
  audit?: { findings: number; serious: number };
  error?: string;
  gateRuns?: { attempt: number; status: string }[];
  costUsd?: number;
  turns?: number;
  sessionId?: string;
  cwd?: string;
  configDir?: string;
  model?: string;
  effort?: string;
  ctxPct?: number;
  tokens?: number;
  /** How many files it wrote so far. */
  files?: number;
}

type ReportSummary = { agent: string; text: string; artifact: string };

export type AuditResult = {
  kind: 'audit';
  summaries: ReportSummary[];
  scope: string[];
  counts: Record<string, number>;
  findings: (AuditFinding & { agent: string })[];
};

export type ReadinessResult = {
  kind: 'readiness';
  verdict: ReadinessVerdict;
  summaries: ReportSummary[];
  criteria: (Criterion & { agent: string })[];
  met: number;
  gaps: (Gap & { agent: string })[];
  work: Readiness['work'];
  derivedCriteria: boolean;
};

/**
 * What the task's agents reported, merged: `{ kind: 'readiness', verdict, criteria, gaps, work, ... }` or
 * `{ kind: 'audit', counts, findings, ... }`; null until an agent reported.
 */
export type Result = AuditResult | ReadinessResult;

export interface TaskComment {
  seq: number | undefined;
  at: string;
  key: string;
  what: string;
  ok: boolean;
  via: string | undefined;
  error?: string;
}

/** A line of the activity feed. */
export interface FeedEvent {
  seq: number | undefined;
  at: string;
  type: string;
  tone: string;
  icon: string;
  text: string;
  artifact?: string;
}

/**
 * What became of a review's finding: a fix round took it up (`fixed`; `again`: a later review found it still there),
 * works on it now (`fixing`), did what it could until the review reads it again (`made`) or has it ahead (`next`); it is
 * `left` as it is (the Loop fixes no finding of its severity), yours to settle (`yours`), or `open`: no round took it up.
 */
export type FindingState = 'fixed' | 'again' | 'fixing' | 'made' | 'next' | 'left' | 'yours' | 'open';

export interface ReviewRound {
  round: number;
  findings: (Finding & { agents: string[]; state: FindingState })[];
}

/** Everything the task screen shows, before the checkpoint and ticket the panel adds. */
export type TaskDetail = Omit<Card, 'result'> & {
  /** Why it is where it is: what it waits for, what holds it back, what a Resume would run into. Main reason first. */
  why: Reason[];
  /** The background engine runs it (its status is `elsewhere`). */
  inBackground: boolean;
  input: string;
  auto: boolean;
  gitMode: GitMode;
  /** Queued for the checkouts, it could start now in worktrees of its own (`useWorktree`). */
  canUseWorktree: boolean;
  effort: Record<string, Effort>;
  model: Record<string, string>;
  instructions: TaskInstruction[];
  /** The files attached to it, by their paths in its folder. */
  attached: string[];
  pipeline: StoredPipeline;
  plan: PlanMeta | null;
  spec: { title: string; acceptanceCriteria: string[]; links: SpecLink[] } | null;
  openFindings: Finding[];
  /** What each review round found, and what became of it: oldest first. */
  reviews: ReviewRound[];
  result: Result | null;
  comments: TaskComment[];
  answers: Answer[];
  steps: StepItem[];
  events: FeedEvent[];
  files: { path: string; size: number; mtime: number }[];
  taskDir: string;
  permissions: PermissionRequest[];
  /** The agents a message reaches now, by their transcripts' keys: those working on a turn. */
  messageTo: string[];
  /** The context, tokens and cost of each session that runs now, by its transcript's key. */
  liveUsage: Record<string, UsageItem>;
};

/** A message for a task's agents: for the one whose transcript is `key`; without it, for every one working now. */
export interface AgentMessage {
  text: string;
  key?: string | undefined;
}

/** A finding of a pull request's review, as the question before it is posted lists it. */
export interface ReviewItemView {
  id: string;
  agent: string;
  severity: string;
  problem: string;
  fix?: string;
  path?: string;
  line?: number;
  inline: boolean;
}

/** A service a task's checks wait for your approval of, to run outside the sandbox as it is now. */
export interface PendingService {
  repo: string;
  name: string;
  run: string;
  stop?: string;
  /** Its files the agents changed (none: it waits because the project's config names it). */
  inputs: string[];
  /** What they changed, as `git diff` from the task's base shows it, cut to a few KB. */
  diff?: string;
  reason: string;
  /** What the approval is for: this command, with these files as they are. */
  hash: string;
}

/** A file two commits differ in, and by how many lines; none for one that is not text. */
export interface ChangedFile {
  path: string;
  state: 'new' | 'changed' | 'deleted' | 'renamed';
  /** What a renamed file was called. */
  from?: string;
  added: number | null;
  removed: number | null;
}

/** A repo's check, by its name, and whether it passed. */
export interface GateCheck {
  repo: string;
  name: string;
  ok: boolean;
}

/** One try of a step at its repo's checks. */
export interface GateTry {
  attempt: number;
  /** The names of the checks that passed. */
  passed: string[];
  /** The end of each red one's output; `log` has all of it, of the last try. */
  red: { repo: string; name: string; cmd?: string; log?: string; output: string }[];
}

/** One file's change as a patch; `cut`: too long, so only its start. */
export interface FilePatch {
  patch: string;
  cut: boolean;
}

export interface CheckpointContext {
  format: 'markdown' | 'log';
  text: string;
  /** Red checks that wait for your approval of the services they need. */
  services?: PendingService[];
  /** Red checks: every try of the step at them, how many it had, and what its agent said in the end. */
  tries?: GateTry[];
  maxTries?: number;
  says?: string;
  /** After a split: the tasks the ticket's sub-tasks became. */
  children?: string[];
  /** Before a split: the ticket's open sub-tasks, which become tasks if you say so. */
  subtasks?: { key: string; summary: string; type: string }[];
  file?: string | undefined;
  repos?: { name: string; branch: string | null; base: string; files: number; dir: string }[];
  /** Before a push: every file it would send, by repo. Before a review is posted: every file its reviewers read. */
  changes?: (ChangedFile & { repo: string })[];
  /** Before a push: how the repos' checks went the last time they ran. */
  checks?: GateCheck[];
  /** Before a push that opens PRs: how each would open, for you to change. `draftOnly`: `policy.draftPrsOnly`. */
  pr?: { title: string; summary: string; draftOnly: boolean };
  /** Before a push: what looks like a credential in what it would publish. */
  secrets?: (SecretFinding & { repo: string })[];
  /** Before a push: what the agents left to you (a check that could not run here, a choice they made). */
  forUser?: LeftToUser[];
  /** Before a push: what the sandbox opened for this task without asking (`policy.autoWiden`). */
  widened?: string;
  /** Before a push: changed files git runs as hooks, here or on your machine later. */
  hooks?: { repo: string; file: string }[];
  /**
   * Changes agents made to the repos' settings, kept for you: the file as it is now (null: not there yet) and as written
   * (null: tried with a command the sandbox refused, its content not known).
   */
  protectedChanges?: { repo: string; file: string; before: string | null; after: string | null; instructionsOnly: boolean }[];
  /** Whether Claudestrator applies them when you say so (`policy.protectedChanges` is not `off`). */
  canApply?: boolean;
  /**
   * Before a pull request's review is posted: each finding, and whether it would be a comment on its line; the repo it
   * is in and the branch it comes from, where a task that fixes the findings starts.
   */
  /** `single`: the review goes as one comment, in place of the last one a review of yours posted (`pr.post: summary`, or fixes pushed). */
  review?: { url: string; repo: string; head: string; items: ReviewItemView[]; single?: true };
  /** A review whose blocking findings are all about files no agent changes: those files. */
  humanFiles?: string[];
}

/** What the task's pipeline editor shows: its stages, from which one they can change, and the agents to add. */
export interface PipelineEdit {
  from: number;
  stages: { agent: string; output: Output; scope: Scope; color: string | undefined }[];
  choices: { name: string; output: Output; runs: Runs | undefined; color: string | undefined; description: string; enabled: boolean }[];
  warnings: string[];
}

/** Where the task screen shows a failure Claude Code can be asked to fix: the question it waits at, or its last run's error. */
export type FixSource = 'checkpoint' | 'error';

export type TaskScreen = TaskDetail & {
  checkpointContext?: CheckpointContext;
  checkpointFull?: Checkpoint;
  /** Where the screen shows a failure Claude Code can be asked to fix ("Fix in chat"), or null. */
  fix: FixSource | null;
  ticket: string;
  /** The plan as its planner wrote it last; empty until there is one. */
  planText: string;
  pipelineEdit: PipelineEdit | null;
  /** The pipeline as its diagram draws it: where each step is, the branch taken, the round of the loop. */
  flow: FlowItem[];
  /** Whether it keeps the computer awake while it runs: until when (ms), or null for as long as it runs. */
  awake: { until: number | null } | null;
  /** Claude Code sessions in terminals opened for it (Fix in chat, Continue in terminal) and still open, oldest first. */
  terminals: TermSession[];
  /** The machine this task was being handed to when the link dropped, and whether it arrived is not known yet; else null. */
  handoffPending: string | null;
};

export interface CommentResult {
  ok: boolean;
  error?: string;
  id?: string;
}

export interface WorktreeResult {
  repo: string;
  status: string;
  error?: string;
}

/** A file attached to a task, as the page sends it. */
export interface AttachedFile {
  name: string;
  /** Its bytes, in base64. */
  data: string;
}

/** What the composer sends to start a task or preview one. */
export interface ComposerArgs {
  text?: string;
  auto?: boolean;
  no?: string[];
  key?: string | undefined;
  effort?: Record<string, string>;
  /** The model of an agent for this task alone, by agent; the others keep theirs. */
  model?: Record<string, string>;
  /** The only repos the task may change (`--repos` in the text says the same); without them, any configured one. */
  repos?: string[] | undefined;
  scenario?: string | undefined;
  /** The id of the group the task belongs to. */
  group?: string | undefined;
  /**
   * Instead of `group`: the task whose group this one joins, as that task has it (the config's, as it is now, when it
   * has one of that id), so a group made from a ticket, which only its tasks hold, is joined too.
   */
  groupOf?: string | undefined;
  /** The ids of the instructions every agent of the task gets. */
  instructions?: string[] | undefined;
  /** The branch the task starts from, in each repo where origin has it (`--base` in the text says the same); empty: each repo's base. */
  base?: string | undefined;
  /**
   * A pull request's review started by a trigger (a hook when the PR is opened, `claudestrator start --once`): none is
   * started when one of the same scenario still runs on it, or one already reviewed the commit it is at.
   */
  once?: boolean | undefined;
}

/** What `start` did: `created` false, a task that was there; `skipped`, why a `once` start made none. */
export interface Started {
  taskId: string;
  created: boolean;
  skipped?: 'running' | 'reviewed';
}

/** What became of one link of `startReviews`: the task it started (or left be), or why none. */
export interface ReviewStart {
  link: string;
  /** `owner/name#12`; none when it is no pull request's link. */
  ref?: string;
  started?: Started;
  error?: string;
}

/** What a composer input would do, without creating anything. */
export type Preview =
  | { ok: false; error: string }
  | { ok: true; empty: true }
  | {
      ok: true;
      empty?: undefined;
      source: Source;
      taskId: string;
      exists: boolean;
      scenario: string;
      scenarioName: string;
      scenarioDetected: boolean;
      pipeline: Pipeline;
      effort: Record<string, string>;
      warnings: string[];
      problem?: string;
      outline?: Chip[];
    };

// ---------- a task handed to another machine ----------

/** The task is over there. `goesOn`: it runs or asks there as it did here; `problem`: why it does not, though it did here. */
export interface Moved {
  goesOn: boolean;
  problem: string | null;
}
