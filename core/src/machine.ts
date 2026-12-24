// The task state machine. Pure: the same events always give the same state, and an illegal
// event (a skipped approval, an extra review round, a push before it was confirmed) is rejected.
import { CHECKPOINT_OPTIONS, INTAKE, JIRA_ONLY_OPTIONS, REPO_NAME, isInfoEvent } from './protocol';
import { onRepos, reposBeforePlan } from './pipeline';
import { stepRuns } from './conditions';
import { mergeWidening } from './widen';
import { findingsToFix, fixOf, mergedFindings, overLimits } from './review-rules';
import type { Checkpoint, CheckpointId, Finding, NextMode, Output, OrchEvent, PlanMeta, PlanQuestion, PlanRepo, ProtectedChange, RecordedVerdict, ReviewLoop, Stage, Step, StepRef, TestBug, TaskState, Transition, TransitionErrorCode } from './types';

/** The event of one type: `Ev<'stopped'>`. */
type Ev<T extends OrchEvent['type']> = Extract<OrchEvent, { type: T }>;

const ok = (state: TaskState): Transition => ({ ok: true, state });
const fail = (code: TransitionErrorCode, message: string): Transition => ({ ok: false, error: { code, message } });

const sameStep = (a: StepRef, b: StepRef): boolean => a.agent === b.agent && (a.repo ?? null) === (b.repo ?? null);
const describe = (s: StepRef): string => (s.repo ? `${s.agent} @ ${s.repo}` : s.agent);
const clone = <T>(v: T): T => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));

function transition(state: TaskState | null, event: OrchEvent): Transition {
  if (isInfoEvent(event)) return state ? ok(state) : fail('no_task', 'the first event must be task_created');
  if (event.type === 'task_created') {
    if (state) return fail('already_created', `task ${state.taskId} already exists`);
    return ok(created(event));
  }
  if (!state) return fail('no_task', 'the first event must be task_created');
  if (state.status === 'done') return fail('task_done', `task ${state.taskId} is finished`);
  if (state.handedOff) return fail('handed_off', `task ${state.taskId} was handed to ${state.handedOff.to}; it goes on there`);

  const s = clone(state);
  s.updatedAt = event.at;

  // You may reshape what is still to come at any time, even while an agent runs or a question waits.
  if (event.type === 'pipeline_changed') return pipelineChanged(s, event);
  if (event.type === 'stopped') {
    if (s.status === 'stopped') return fail('already_stopped', 'task is already stopped');
    s.status = 'stopped';
    return ok(s);
  }
  if (event.type === 'resumed') {
    if (s.status !== 'stopped') return fail('not_stopped', 'only a stopped task can be resumed');
    s.status = s.checkpoint ? 'waiting' : 'active';
    return ok(s);
  }
  if (event.type === 'handed_off') {
    if (s.status !== 'stopped') return fail('not_stopped', 'only a stopped task can be handed to another machine; stop it first');
    s.handedOff = { handoffId: event.handoffId, to: event.to };
    return ok(s);
  }
  if (event.type === 'received') {
    if (s.status !== 'stopped') return fail('not_stopped', 'a task is received stopped; it is resumed after');
    s.pathMoves = [...(s.pathMoves ?? []), ...event.moves];
    s.cameFrom = event.from;
    return ok(s);
  }
  if (s.status === 'stopped') return fail('task_stopped', 'task is stopped; send resumed first');
  if (s.checkpoint && event.type !== 'checkpoint_answered') {
    return fail('awaiting_checkpoint', `waiting for checkpoint "${s.checkpoint.id}"; answer it first`);
  }

  switch (event.type) {
    case 'intake_completed':
      return intakeCompleted(s, event);
    case 'stage_started':
      return stageStarted(s, event);
    case 'stage_completed':
      return stageCompleted(s, event);
    case 'stage_failed': {
      const at = s.running.findIndex((r) => sameStep(r, event));
      if (at === -1) return fail('not_running', `${describe(event)} is not running`);
      const step = s.running[at]!;
      s.running.splice(at, 1);
      // What it changed of the settings before it failed is not lost: it comes up when the step ends well.
      if (event.protectedChanges && event.protectedChanges.length) s.proposed = mergeProposed(s.proposed ?? [], event.protectedChanges);
      // A member of a parallel group: the others finish first, then you are asked.
      if (s.parallel && s.pipeline.stages[step.stage]!.group === s.parallel.id) {
        s.parallel.failed.push({ step, error: event.error, ...(event.blocked && { blocked: true as const }) });
        settleGroup(s, event.at);
        return ok(s);
      }
      if (event.again) {
        setNext({ s, step, mode: 'retry' });
        return ok(s);
      }
      const fixers = event.bugs ? bugFixSteps(s, step, event.bugs) : [];
      if (event.bugs && fixers.length) {
        s.bugFix = { bugs: event.bugs, left: fixers, back: step };
        s.bugRounds = (s.bugRounds ?? 0) + 1;
        setNext({ s, step: fixers[0]!, mode: 'bugs' });
        return ok(s);
      }
      openCheckpoint(s, 'agent-failure', { at: event.at, step, reason: event.error, ...(event.blocked && { blocked: true }) });
      return ok(s);
    }
    case 'checkpoint_answered':
      return checkpointAnswered(s, event);
    case 'sandbox_widened':
      s.widened = mergeWidening(s.widened, event);
      return ok(s);
    case 'worktree_chosen':
      if (s.gitMode === 'worktree') return fail('worktree_already', 'the task works in worktrees already');
      s.gitMode = 'worktree';
      if (event.baseBranches) s.baseBranches = event.baseBranches;
      if (event.repos) s.repos = event.repos;
      return ok(s);
    case 'branch_joined':
      s.starts = { ...s.starts, ...event.starts };
      return ok(s);
    case 'committed':
      if (s.phase !== 'finish' || s.finishStep !== 'commit') return fail('not_committing', 'nothing to commit at this point');
      delete s.lastFailure;
      afterCommit(s, event.at);
      return ok(s);
    case 'commit_failed':
      if (s.phase !== 'finish' || s.finishStep !== 'commit') return fail('not_committing', 'nothing to commit at this point');
      openCheckpoint(s, 'hook-failure', { at: event.at, reason: `${event.repo}: ${event.output}` });
      return ok(s);
    case 'published':
      if (s.phase !== 'finish' || s.finishStep !== 'publish') return fail('push_not_confirmed', 'push was not confirmed');
      s.prs = { ...s.prs, ...event.prs };
      // A pull request's fixes went to its own branch: no pull request was opened. Its review is posted to it next.
      if (s.source.kind === 'pr') offerPost(s, { at: event.at, otherwise: 'pushed' });
      else finish(s, 'published');
      return ok(s);
    case 'review_posted':
      if (s.phase !== 'finish' || s.finishStep !== 'post') return fail('post_not_confirmed', 'posting the review was not confirmed');
      s.reviewPosted = { url: event.url, inline: event.inline };
      finish(s, 'posted');
      return ok(s);
    default: {
      // A new event type must be handled above; the compiler says so here.
      const unhandled: never = event;
      return fail('unknown_event', `unhandled event ${(unhandled as { type: string }).type}`);
    }
  }
}

/**
 * Folds a whole event log. A log whose first event is no task is corrupt, so this throws. Any later event was accepted
 * when it was written; with `onSkip`, one the rules (since tightened) no longer accept is skipped and reported, so a task
 * does not become unreadable for a rule that changed after it ran.
 */
function replay(events: OrchEvent[], onSkip?: (event: OrchEvent, message: string) => void): TaskState {
  let state = null as TaskState | null;
  events.forEach((event, i) => {
    const r = transition(state, event);
    if (r.ok) {
      state = r.state;
      return;
    }
    if (!state || !onSkip) throw new Error(`event #${i + 1} (${event.type}) does not replay: ${r.error.message}`);
    onSkip(event, r.error.message);
  });
  if (!state) throw new Error('empty event log');
  return state;
}

const canPush = (s: TaskState): boolean => s.status === 'active' && s.phase === 'finish' && s.finishStep === 'publish';

function created(e: Ev<'task_created'>): TaskState {
  return {
    taskId: e.taskId,
    input: e.input,
    ...(e.title && { title: e.title }),
    source: e.source,
    /** deliver, readiness or audit; logs written before scenarios existed are deliveries. */
    scenario: e.scenario ?? 'deliver',
    /** A custom scenario the task came from; `scenario` is then what it runs as. */
    ...(e.scenarioName && { scenarioName: e.scenarioName, scenarioLabel: e.scenarioLabel }),
    ...(e.group && { group: e.group }),
    ...(e.baseBranch && { baseBranch: e.baseBranch }),
    ...(e.baseBranches && { baseBranches: e.baseBranches }),
    instructions: e.instructions ?? [],
    auto: e.auto,
    pipeline: e.pipeline,
    knownRepos: e.knownRepos,
    files: e.files ?? [],
    contextFiles: e.contextFiles ?? [],
    gitMode: e.gitMode ?? 'branch',
    /** Effort chosen for this task only, per agent; it wins over the agents' configured effort. */
    effort: e.effort ?? {},
    /** Model per agent for this task (a custom scenario's own); it wins over the agents' configured model. */
    model: e.model ?? {},
    /** What a custom scenario's steps add to their agents' instructions. */
    stepInstructions: e.stepInstructions ?? {},
    /** Logs written before it was set read their tickets as Claudestrator always did. */
    intake: e.intake ?? { ...INTAKE },
    limits: e.limits,
    status: 'active',
    phase: 'intake',
    repos: [],
    next: null,
    nextMode: 'initial',
    feedback: null,
    running: [],
    checkpoint: null,
    // A scenario's own Loop says how many rounds it runs; the one outputs make runs `limits.reviewRounds`.
    review: { round: 1, maxRounds: e.pipeline.reviewLoop && e.pipeline.reviewLoop.explicit ? e.pipeline.reviewLoop.maxRounds : e.limits.reviewRounds, fixing: false, fixRepos: [], emptyRounds: 0, verdicts: [], lastVerdicts: [], openFindings: [] },
    finishStep: null,
    gateFailures: [],
    artifacts: [],
    /** Readiness and audit results: `{ agent, output, artifact, value }`. */
    reports: [],
    answers: [],
    prs: {},
    createdAt: e.at,
    updatedAt: e.at,
  };
}

/**
 * Repos a plan names that this task may not touch: with repos configured, any other; without, anything that is not a
 * plain folder name of the workspace (`../other`, `/Users/me/dotfiles`), since the name becomes the path agents write in.
 */
function unknownRepos(s: TaskState, repos: PlanRepo[]): string[] {
  const names = repos.map((r) => r.name);
  if (s.knownRepos.length === 0) return names.filter((n) => !REPO_NAME.test(n));
  return names.filter((n) => !s.knownRepos.includes(n));
}

function intakeCompleted(s: TaskState, e: Ev<'intake_completed'>): Transition {
  if (s.phase !== 'intake') return fail('intake_done', 'intake already completed');
  // A pipeline without a planner gets its plan from the engine: the repos the task names and a branch for the ticket.
  if (e.plan) {
    const unknown = unknownRepos(s, e.plan.repos);
    if (unknown.length) return fail('unknown_repo', `unknown repos: ${unknown.join(', ')}`);
    s.plan = e.plan;
    s.repos = e.plan.repos.filter((r, i, all) => all.findIndex((x) => x.name === r.name) === i);
  }
  if (e.repos) {
    const unknown = unknownRepos(s, e.repos);
    if (unknown.length) return fail('unknown_repo', `unknown repos: ${unknown.join(', ')}`);
    s.repos = e.repos;
  }
  const stages = s.pipeline.stages;
  if (reposBeforePlan(stages) && s.repos.length === 0) {
    return fail('repos_required', `"${stages.find(onRepos)!.agent}" runs per repo before any plan names repos; pass repos with intake_completed`);
  }
  s.spec = e.spec;
  s.phase = 'stages';
  setNext({ s, step: firstRunnable({ s, pass: passSteps(s), from: 0 }), mode: 'initial' });
  // A ticket with open sub-tasks waits for you: this ticket alone, or its sub-tasks as tasks of their own too.
  if (e.subtasks && e.subtasks.length) openCheckpoint(s, 'split', { at: e.at });
  // Logs from before that question: its sub-tasks became tasks as it was read, in the group it joins.
  else if (e.split) {
    s.group = e.split.group;
    s.children = e.split.children;
    openCheckpoint(s, 'split', { at: e.at });
  }
  return ok(s);
}

function stageStarted(s: TaskState, e: Ev<'stage_started'>): Transition {
  if (s.phase !== 'stages') return fail('not_in_stages', `no stage can start during ${s.phase}`);
  // Members of a parallel group start in any order, while the others run.
  const mate = groupPending(s).find((m) => sameStep(m, e));
  if (s.running.length) {
    if (!mate) return fail('already_running', `${describe(s.running[0]!)} is still running`);
    startStep(s, mate);
    return ok(s);
  }
  if (!s.next) return fail('nothing_next', 'no stage is due');
  if (!sameStep(s.next, e) && !mate) return fail('wrong_stage', `expected ${describe(s.next)}, got ${describe(e)}`);
  startStep(s, mate ?? s.next);
  s.next = null;
  // The feedback stays with the running step until it ends: run again after a Stop or a reload, it still has it.
  return ok(s);
}

function stageCompleted(s: TaskState, e: Ev<'stage_completed'>): Transition {
  const at = s.running.findIndex((r) => sameStep(r, e));
  if (at === -1) return fail('not_running', `${describe(e)} is not running`);
  const step = s.running[at]!;
  const stage = s.pipeline.stages[step.stage]!;
  delete s.lastFailure;

  if (stage.output === 'plan') {
    if (!e.plan) return fail('plan_meta_required', `plan stage "${step.agent}" must report the plan's JSON block`);
    const unknown = unknownRepos(s, e.plan.repos);
    if (unknown.length) return fail('unknown_repo', `plan names unknown repos: ${unknown.join(', ')}`);
  }
  if (stage.output === 'verdict' && !e.verdict) return fail('verdict_required', `verdict stage "${step.agent}" must report a verdict`);
  if (stage.output === 'readiness' && !e.readiness) return fail('readiness_required', `readiness stage "${step.agent}" must report its criteria`);
  if (stage.output === 'audit' && !e.audit) return fail('audit_required', `audit stage "${step.agent}" must report its findings`);

  s.running.splice(at, 1);
  s.artifacts.push({ agent: step.agent, ...(step.repo && { repo: step.repo }), round: s.review.round, output: stage.output, path: e.artifact, at: e.at });
  // Its checks as they are now: red ones you went on past are no longer red once it ends without (a later round's run).
  if (e.gates !== 'fail') s.gateFailures = s.gateFailures.filter((g) => !sameStep(g, step));

  switch (stage.output) {
    case 'plan':
      s.plan = e.plan!;
      // Each repo once (the engine has the planner correct a plan that names one twice): a step per repo would
      // otherwise find its own first copy and run again and again.
      s.repos = e.plan!.repos.filter((r, i, all) => all.findIndex((x) => x.name === r.name) === i);
      // A question only you can answer stops the plan, also where it is not approved by hand (a task on auto).
      if (stage.approval || blockingQuestions(s.plan).length) openPlanApproval({ s, step, at: e.at });
      else advance({ s, from: step, at: e.at });
      return ok(s);
    case 'code':
    case 'tests':
      if (e.protectedChanges && e.protectedChanges.length) s.proposed = mergeProposed(s.proposed ?? [], e.protectedChanges);
      // A step run again was told what it left before, and says anew what still holds.
      if (s.forUser || e.forUser) s.forUser = [...(s.forUser ?? []).filter((x) => !sameStep(x, step)), ...(e.forUser ?? []).map((text) => ({ agent: step.agent, ...(step.repo && { repo: step.repo }), text }))];
      if (e.gates === 'fail') openCheckpoint(s, 'gate-failure', { at: e.at, step });
      else afterWork({ s, step, at: e.at });
      return ok(s);
    case 'verdict':
      s.review.verdicts.push({ agent: step.agent, artifact: e.artifact, status: e.verdict!.status, findings: e.verdict!.findings, ...(e.emptyDiff && { emptyDiff: true }) });
      if (inGroup(s, step)) memberDone({ s, step, at: e.at });
      else if (s.pipeline.reviewLoop && s.pipeline.reviewLoop.end === step.stage) evaluateRound({ s, at: e.at, step });
      else advance({ s, from: step, at: e.at });
      return ok(s);
    case 'readiness':
    case 'audit':
      // One report per agent; a retried agent replaces its earlier one.
      s.reports = [...(s.reports || []).filter((r) => r.agent !== step.agent), { agent: step.agent, output: stage.output, artifact: e.artifact, value: e[stage.output] }];
      if (inGroup(s, step)) memberDone({ s, step, at: e.at });
      else advance({ s, from: step, at: e.at });
      return ok(s);
    default: {
      const unhandled: never = stage.output;
      return fail('unknown_output', `unknown output ${unhandled as string}`);
    }
  }
}

function checkpointAnswered(s: TaskState, e: Ev<'checkpoint_answered'>): Transition {
  const cp = s.checkpoint;
  if (!cp) return fail('no_checkpoint', 'no checkpoint is open');
  if (cp.id !== e.id) return fail('wrong_checkpoint', `open checkpoint is "${cp.id}", not "${e.id}"`);
  if (!cp.options.includes(e.option)) return fail('invalid_option', `"${e.option}" is not an option of "${cp.id}": ${cp.options.join(', ')}`);
  if (cp.id === 'split' && e.option !== 'continue' && !e.split && !s.children) return fail('invalid_option', `"${e.option}" needs the tasks the sub-tasks became`);
  s.answers.push({ id: e.id, option: e.option, ...(e.feedback && { feedback: e.feedback }), at: e.at });
  s.checkpoint = null;
  s.status = 'active';
  const feedback = e.feedback ?? null;

  if (e.option === 'stop') {
    // Keep the checkpoint so a resume asks the same question again.
    s.checkpoint = cp;
    s.status = 'stopped';
    return ok(s);
  }

  switch (cp.id) {
    case 'approve-step': {
      const step = cp.step!;
      const loop = s.pipeline.reviewLoop;
      if (e.option === 'retry') {
        // Its result goes, so the run again is the one that counts.
        s.review.verdicts = s.review.verdicts.filter((v) => v.agent !== step.agent);
        // A per-repo stage waited after its last repo: it runs again from its first one, each repo with your words.
        const first = passSteps(s).find((p) => p.stage === step.stage) ?? step;
        if (step.repo) s.rerun = { stage: step.stage, feedback };
        setNext({ s, step: first, mode: 'retry', feedback });
      } else if (loop && [step, ...groupSteps(s, step)].some((m) => m.stage === loop.end)) passReview(s);
      else advance({ s, from: step, at: e.at, approved: true });
      break;
    }
    case 'approve-plan':
      if (e.option === 'change') setNext({ s, step: cp.step!, mode: 'replan', feedback });
      else advance({ s, from: cp.step!, at: e.at });
      break;
    case 'gate-failure':
      if (e.option === 'retry') {
        if (e.model) s.model = { ...s.model, [cp.step!.agent]: e.model };
        setNext({ s, step: cp.step!, mode: 'retry', feedback });
      } else {
        s.gateFailures.push(cp.step!);
        afterWork({ s, step: cp.step!, at: e.at });
      }
      break;
    case 'agent-failure':
      setNext({ s, step: cp.step!, mode: 'retry', feedback });
      break;
    case 'review-limit':
      if (e.option === 'retry') {
        s.review.maxRounds += 1;
        startFixRound(s, { feedback });
      } else passReview(s);
      break;
    case 'protected-changes':
      // The step again, to make what it tried with a command with its file tools: what it kept waits on.
      if (e.option === 'retry') setNext({ s, step: cp.step!, mode: 'retry', feedback });
      else {
        // Applied (the engine wrote them before it answered) or left: either way they are no longer waiting.
        delete s.proposed;
        advance({ s, from: cp.step!, at: e.at });
      }
      break;
    case 'hook-failure':
      s.finishStep = 'commit';
      break;
    case 'split':
      // Its sub-tasks became tasks in the ticket's group, which it joins. Closed: they do the work. Else it goes on with
      // its first step, as the whole ticket.
      if (e.split) {
        s.group = e.split.group;
        s.children = e.split.children;
      }
      if (e.option === 'close') finish(s, 'split');
      break;
    case 'confirm-push':
      if (e.option === 'local') finish(s, 'local');
      else if (e.option === 'change') sendBack(s, feedback);
      else {
        if (e.pr) s.prWish = e.pr;
        s.finishStep = 'publish';
      }
      break;
    case 'post-review':
      // What you left out stays out of the post, and of what "Fix in terminal" asks to fix.
      if (e.omit && e.omit.length) s.reviewOmit = e.omit;
      // Fixes pushed to the pull request stay its outcome when nothing is posted about them.
      if (e.option === 'skip') finish(s, fixesPushed(s) ? 'pushed' : 'completed');
      else s.finishStep = 'post';
      break;
    default: {
      const unhandled: never = cp.id;
      return fail('wrong_checkpoint', `unhandled checkpoint ${unhandled as string}`);
    }
  }
  return ok(s);
}

/**
 * The first stage a pipeline edit may change, or -1 once the stages are through. Everything before it has run,
 * runs now or waits for you: a per-repo block counts whole (it runs repo by repo), and a fix round keeps its loop.
 */
function editableFrom(s: TaskState): number {
  if (s.status === 'done') return -1;
  if (s.phase === 'intake') return 0;
  if (s.phase !== 'stages') return -1;
  const { stages, reviewLoop } = s.pipeline;
  const current = s.running[0] || (s.checkpoint && s.checkpoint.step) || s.next;
  let at = current ? current.stage : reviewLoop ? reviewLoop.end : stages.length - 1;
  while (stages[at]!.scope === 'repo' && at + 1 < stages.length && stages[at + 1]!.scope === 'repo') at++;
  // A parallel group counts whole, as it runs at once.
  while (stages[at]!.group !== undefined && at + 1 < stages.length && stages[at + 1]!.group === stages[at]!.group) at++;
  if (s.review.fixing && reviewLoop) at = Math.max(at, reviewLoop.end);
  // The tests step the developers fix bugs for runs again after them.
  if (s.bugFix) at = Math.max(at, s.bugFix.back.stage);
  return at + 1;
}

function pipelineChanged(s: TaskState, e: Ev<'pipeline_changed'>): Transition {
  const from = editableFrom(s);
  if (from === -1) return fail('pipeline_locked', 'the pipeline cannot change once its stages are through');
  const before = s.pipeline.stages;
  const { stages } = e.pipeline;
  const same = (a?: Stage, b?: Stage): boolean => Boolean(a && b) && a!.agent === b!.agent && a!.output === b!.output && a!.scope === b!.scope;
  for (let i = 0; i < from; i++) {
    if (!same(before[i], stages[i])) return fail('pipeline_locked', `"${before[i]!.agent}" has run or is running; only the stages after it can change`);
  }
  const names = stages.map((st) => st.agent);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) return fail('pipeline_duplicate', `"${twice}" is in the pipeline twice`);
  // The scenario's push of a pull request's fixes is its own, not its steps': it stays.
  s.pipeline = { mode: e.pipeline.mode, stages, reviewLoop: e.pipeline.reviewLoop, ...(s.pipeline.prPush && { prPush: s.pipeline.prPush }), ...(s.pipeline.prPost && { prPost: s.pipeline.prPost }), ...(s.pipeline.prPostWhen && { prPostWhen: s.pipeline.prPostWhen }) };
  return ok(s);
}

/** Failures a retry answers, and can repeat as they were: an agent's step, a commit a hook rejected. */
const RETRIED: CheckpointId[] = ['agent-failure', 'hook-failure'];

/** The words of a failure, without what differs between two runs of the same one: counts, ids, hashes. */
function failureWords(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/\b[0-9a-f]{7,}\b|\d+/g, ' ').split(/[^\p{L}_]+/u).filter((w) => w.length > 2));
}

/** Whether two failures read as the same one: an agent words its blocker anew each time, so most of their words. */
function sameFailure(a: string, b: string): boolean {
  const x = failureWords(a);
  const y = failureWords(b);
  if (!x.size || !y.size) return a.trim() === b.trim();
  const both = [...x].filter((w) => y.has(w)).length;
  return both / (x.size + y.size - both) >= 0.6;
}

interface CheckpointArgs {
  at: string;
  step?: Step | undefined;
  reason?: string | undefined;
  blocked?: boolean | undefined;
}

function openCheckpoint(s: TaskState, id: CheckpointId, { at, step, reason, blocked }: CheckpointArgs): void {
  const jira = s.source.kind === 'jira';
  // A pull request from a fork is not pushed to from here: its fixes stay local.
  const fork = id === 'confirm-push' && Boolean(s.spec && s.spec.pr && s.spec.pr.fork);
  const options = CHECKPOINT_OPTIONS[id].filter((o) => (jira || !JIRA_ONLY_OPTIONS.includes(o)) && !(fork && o === 'push') && !(id === 'confirm-push' && o === 'change' && !changesCode(s)));
  const last = s.lastFailure;
  const repeated = Boolean(reason && last && last.id === id && (last.step && step ? sameStep(last.step, step) : !last.step && !step) && sameFailure(last.reason, reason));
  if (reason && RETRIED.includes(id)) s.lastFailure = { id, ...(step && { step }), reason };
  s.checkpoint = { id, options, ...(step && { step }), ...(reason && { reason }), ...(blocked && { blocked: true }), ...(repeated && { repeated: true }), at };
  s.status = 'waiting';
}

/**
 * The steps of the current pass, derived from the pipeline and the plan's repos.
 * Consecutive `repo` stages form a block that runs repo by repo (developer for A, then for B); a `repos` stage
 * runs once after it, across every repo (the tester). A fix round covers only `restartAt..end` and only the
 * repos with blocking findings.
 */
function passSteps(s: TaskState): Step[] {
  const { stages, reviewLoop } = s.pipeline;
  const fixing = s.review.fixing && reviewLoop !== null;
  const from = fixing ? reviewLoop!.restartAt : 0;
  const to = fixing ? reviewLoop!.end : stages.length - 1;
  const repos = fixing ? s.repos.filter((r) => s.review.fixRepos.includes(r.name)) : s.repos;

  const steps: Step[] = [];
  let i = from;
  while (i <= to) {
    if (stages[i]!.scope !== 'repo') {
      steps.push({ stage: i, agent: stages[i]!.agent });
      i++;
      continue;
    }
    let j = i;
    while (j <= to && stages[j]!.scope === 'repo') j++;
    for (const repo of repos) {
      for (let k = i; k < j; k++) {
        if (stages[k]!.output === 'code' && repo.mode === 'tests_only') continue;
        steps.push({ stage: k, agent: stages[k]!.agent, repo: repo.name });
      }
    }
    i = j;
  }
  return steps;
}

interface SetNextArgs {
  s: TaskState;
  step: Step | null;
  mode: NextMode;
  feedback?: string | null | undefined;
}

function setNext({ s, step, mode, feedback = null }: SetNextArgs): void {
  s.next = step;
  s.nextMode = mode;
  s.feedback = feedback;
  if (!step) enterFinish(s);
}

/**
 * The same file of the same repo once: a later change to it replaces the earlier one, but a try with a command (no
 * content) does not replace a change with its content.
 */
function mergeProposed(was: ProtectedChange[], now: ProtectedChange[]): ProtectedChange[] {
  const key = (c: ProtectedChange): string => `${c.repo}\u0000${c.file}`;
  const kept = new Map(was.map((c) => [key(c), c]));
  for (const c of now) if (c.artifact || !kept.get(key(c))?.artifact) kept.set(key(c), c);
  return [...kept.values()];
}

interface AfterWorkArgs {
  s: TaskState;
  step: Step;
  at: string;
}

/** After a code or tests step: its changes to the repos' settings go to you first, then the task moves on. */
function afterWork({ s, step, at }: AfterWorkArgs): void {
  if (s.proposed && s.proposed.length) openCheckpoint(s, 'protected-changes', { at, step });
  else advance({ s, from: step, at });
}

/** The plan's questions only you can answer: with any, it is not approved until a new plan has none. */
const blockingQuestions = (plan: PlanMeta | undefined): PlanQuestion[] => (plan ? plan.openQuestions.filter((q) => q.blocking === true) : []);

interface OpenPlanApprovalArgs {
  s: TaskState;
  step: Step;
  at: string;
}

/** The plan's question to you: without approve while it holds a question only you can answer, which "change" carries. */
function openPlanApproval({ s, step, at }: OpenPlanApprovalArgs): void {
  openCheckpoint(s, 'approve-plan', { at, step });
  if (blockingQuestions(s.plan).length) s.checkpoint!.options = s.checkpoint!.options.filter((o) => o !== 'approve' && o !== 'approve-post');
}

interface AdvanceArgs {
  s: TaskState;
  from: Step;
  at: string;
  approved?: boolean | undefined;
}

/** Moves on after `from`; where the scenario says You approve after it, the task waits for you first. */
function advance({ s, from, at, approved = false }: AdvanceArgs): void {
  const fix = s.bugFix;
  if (fix && fix.left[0] && sameStep(fix.left[0], from)) {
    fix.left.shift();
    setNext({ s, step: fix.left[0] ?? fix.back, mode: fix.left[0] ? 'bugs' : 'retest' });
    return;
  }
  if (fix && sameStep(fix.back, from)) delete s.bugFix;
  const pass = passSteps(s);
  const i = pass.findIndex((p) => p.stage === from.stage && sameStep(p, from));
  if (!approved && i >= 0 && waitsForYou({ s, step: from, rest: pass.slice(i + 1) })) return openApproval({ s, step: from, at });
  if (approved) delete s.rerun;
  const next = i >= 0 ? firstRunnable({ s, pass, from: i + 1 }) : null;
  if (next && s.rerun && next.stage === s.rerun.stage) setNext({ s, step: next, mode: 'retry', feedback: s.rerun.feedback });
  else setNext({ s, step: next, mode: s.review.fixing ? 'fix' : 'initial' });
}

/** How often in a review round the tests hand bugs to the developers before one is yours to look at. */
const MAX_BUG_ROUNDS = 2;

/**
 * The developers' steps that fix the bugs a tests step found: the last code stage before it, in the repos the bugs are
 * in (in each of them, when a bug names none the task has). None when no agent may fix them (a scenario without a code
 * stage, a repo planned for tests only) or the rounds are spent: then the bugs are yours.
 */
function bugFixSteps(s: TaskState, step: Step, bugs: readonly TestBug[]): Step[] {
  const { stages } = s.pipeline;
  if (!bugs.length || stages[step.stage]!.output !== 'tests' || (s.bugRounds ?? 0) >= MAX_BUG_ROUNDS) return [];
  const stage = stages.reduce((last, st, i) => (i < step.stage && st.output === 'code' && stepRuns(s, st.when) ? i : last), -1);
  if (stage === -1) return [];
  const { agent, scope } = stages[stage]!;
  const named = bugs.map((b) => b.repo ?? step.repo);
  const known = named.every((n) => s.repos.some((r) => r.name === n));
  const repos = s.repos.filter((r) => (known ? named.includes(r.name) : r.mode !== 'tests_only'));
  if (!repos.length || repos.some((r) => r.mode === 'tests_only')) return [];
  return scope === 'repo' ? repos.map((r) => ({ stage, agent, repo: r.name })) : [{ stage, agent }];
}

interface WaitsForYouArgs {
  s: TaskState;
  step: Step;
  rest: readonly Step[];
}

/**
 * Whether the task waits for you after `step`: its stage says You approve, and `rest` of the pass holds no more of it
 * (a per-repo stage waits after its last repo). A plan has its own approval.
 */
function waitsForYou({ s, step, rest }: WaitsForYouArgs): boolean {
  const st = s.pipeline.stages[step.stage]!;
  return Boolean(st.approve) && st.output !== 'plan' && !rest.some((p) => p.stage === step.stage);
}

interface OpenApprovalArgs {
  s: TaskState;
  step: Step;
  at: string;
}

/** You approve: go on, run the step again with your words (not one of a Parallel, which runs as one), or stop. */
function openApproval({ s, step, at }: OpenApprovalArgs): void {
  delete s.rerun;
  openCheckpoint(s, 'approve-step', { at, step });
  if (s.pipeline.stages[step.stage]!.group !== undefined) s.checkpoint!.options = s.checkpoint!.options.filter((o) => o !== 'retry');
}

interface FirstRunnableArgs {
  s: TaskState;
  pass: Step[];
  from: number;
}

/** The first step of `pass` from `from` on that runs: a step of a branch whose condition does not hold is skipped. */
function firstRunnable({ s, pass, from }: FirstRunnableArgs): Step | null {
  return pass.slice(from).find((p) => stepRuns(s, s.pipeline.stages[p.stage]!.when) && !waitsForFindings(s, p)) ?? null;
}

/**
 * A step that changes code in a pull request's review: its code is there already, so it runs only to fix what a round
 * of the review found, never before the first.
 */
const waitsForFindings = (s: TaskState, step: Step): boolean => s.source.kind === 'pr' && onRepos(s.pipeline.stages[step.stage]!) && !s.review.fixing;

/** The verdicts of the review a task ended with: the last round's, also once the task went past its Loop. */
const reviewedVerdicts = (s: TaskState): RecordedVerdict[] => (s.review.verdicts.length ? s.review.verdicts : s.review.lastVerdicts);

// ---------- parallel groups ----------

/** The steps of the pass in the parallel group of `step`, in order; none when it is in no group. */
function groupSteps(s: TaskState, step: Step): Step[] {
  const id = s.pipeline.stages[step.stage]!.group;
  if (id === undefined) return [];
  return passSteps(s).filter((p) => s.pipeline.stages[p.stage]!.group === id);
}

const inGroup = (s: TaskState, step: Step): boolean => Boolean(s.parallel) && s.pipeline.stages[step.stage]!.group === s.parallel!.id;

/**
 * Members of the group under way (or of the one `next` opens) that may start: not running, not done, not failed. A
 * failed one runs again only when you retry it.
 */
function groupPending(s: TaskState): Step[] {
  const anchor = s.running[0] || s.next;
  if (!anchor) return [];
  const members = groupSteps(s, anchor);
  const p = s.parallel;
  return members.filter((m) => !s.running.some((r) => sameStep(r, m)) && !(p && (p.done.some((d) => sameStep(d, m)) || p.failed.some((f) => sameStep(f.step, m)))));
}

function startStep(s: TaskState, step: Step): void {
  s.running.push(step);
  const id = s.pipeline.stages[step.stage]!.group;
  if (id === undefined) return;
  if (!s.parallel || s.parallel.id !== id) s.parallel = { id, done: [], failed: [] };
  // A failed member you retry is a member again.
  s.parallel.failed = s.parallel.failed.filter((f) => !sameStep(f.step, step));
}

interface MemberDoneArgs {
  s: TaskState;
  step: Step;
  at: string;
}

function memberDone({ s, step, at }: MemberDoneArgs): void {
  s.parallel!.done.push(step);
  settleGroup(s, at);
}

/**
 * Once no member runs: a member that never started (the task stopped first) is next; a failure is yours to answer;
 * else the group is through and the task goes on after it, through the review loop when the group ends it.
 */
function settleGroup(s: TaskState, at: string): void {
  if (s.running.length) return;
  const g = s.parallel!;
  const anchor = g.done[0] || (g.failed[0] && g.failed[0].step);
  const members = anchor ? groupSteps(s, anchor) : [];
  const waiting = members.find((m) => !g.done.some((d) => sameStep(d, m)) && !g.failed.some((f) => sameStep(f.step, m)));
  if (waiting) return setNext({ s, step: waiting, mode: s.review.fixing ? 'fix' : 'initial' });
  const failed = g.failed[0];
  if (failed) return openCheckpoint(s, 'agent-failure', { at, step: failed.step, reason: failed.error, ...(failed.blocked && { blocked: true }) });
  delete s.parallel;
  const last = members[members.length - 1]!;
  const loop = s.pipeline.reviewLoop;
  if (loop && members.some((m) => m.stage === loop.end)) evaluateRound({ s, at, step: last });
  else advance({ s, from: last, at });
}

/** Review rounds in a row with an empty diff after which the loop stops: another fix round would change nothing either. */
const MAX_EMPTY_ROUNDS = 2;

/**
 * The files of the findings a fix round would fix (its Loop's `fix`) when each is about a file no agent changes (the
 * repos' Claude Code or VS Code settings), else null: a fix round would change none of them.
 */
function onlyHumanFindings(verdicts: readonly RecordedVerdict[], loop: ReviewLoop | null): string[] | null {
  const toFix = findingsToFix(mergedFindings(verdicts), loop);
  if (!toFix.length || !toFix.every((f) => f.yours === true)) return null;
  return [...new Set(toFix.map((f) => (f.repo ? `${f.repo}/${f.file}` : f.file!)))];
}

interface EvaluateRoundArgs {
  s: TaskState;
  at: string;
  step: Step;
}

/**
 * After a round's reviews: within the Loop's limits (`until`), the task goes past the Loop; over them, a fix round of
 * the findings its `fix` names, while rounds are left. Over them with none of those to fix, the task asks you.
 */
function evaluateRound({ s, at, step }: EvaluateRoundArgs): void {
  const loop = s.pipeline.reviewLoop;
  const findings = mergedFindings(s.review.verdicts);
  const over = overLimits(findings, loop);
  const blocking = over.length > 0;
  const empty = s.review.verdicts.length > 0 && s.review.verdicts.every((v) => v.emptyDiff);
  s.review.emptyRounds = empty ? s.review.emptyRounds + 1 : 0;
  const yours = blocking ? onlyHumanFindings(s.review.verdicts, loop) : null;
  if (!blocking) {
    if (waitsForYou({ s, step, rest: [] })) openApproval({ s, step, at });
    else passReview(s);
  } else if (!findingsToFix(findings, loop).length) {
    openCheckpoint(s, 'review-limit', { at, reason: `the review has more ${over.join(' and ')} findings than the Loop allows, and its fix rounds fix only ${fixOf(loop).join(' and ')} findings: fix them yourself, raise the limit, or ship as it is` });
  } else if (yours) openCheckpoint(s, 'review-limit', { at, reason: `the blocking findings are about the repos' Claude Code or VS Code settings (${yours.join(', ')}), which no agent changes: make the change yourself, then retry for another review` });
  else if (s.review.emptyRounds >= MAX_EMPTY_ROUNDS) openCheckpoint(s, 'review-limit', { at, reason: `the diff was empty in ${s.review.emptyRounds} review rounds in a row: the agents changed nothing, so another fix round would not help` });
  else if (s.review.round < s.review.maxRounds) startFixRound(s, { feedback: null });
  else openCheckpoint(s, 'review-limit', { at, reason: `round ${s.review.round} of ${s.review.maxRounds} still has more ${over.join(' and ')} findings than the Loop allows` });
}

/** The last step of the pass that changes code, or tests where none does: what you send back before the push goes there. */
const changesCode = (s: TaskState): Step | undefined => {
  const of = (output: Output) => passSteps(s).filter((p) => s.pipeline.stages[p.stage]!.output === output).pop();
  return of('code') ?? of('tests');
};

/**
 * The work goes back to its developers with your words, from the question whether to push it: a fix round in every repo,
 * which the review reads after them; without a Loop, the step that changes the code and what follows it.
 */
function sendBack(s: TaskState, feedback: string | null): void {
  s.phase = 'stages';
  s.finishStep = null;
  if (s.pipeline.reviewLoop) {
    // The review reads the whole change again: what it leaves then is what goes into the PR.
    s.review.openFindings = [];
    s.review.maxRounds = Math.max(s.review.maxRounds, s.review.round + 1);
    return startFixRound(s, { feedback, everyRepo: true });
  }
  s.review.verdicts = [];
  const { stage } = changesCode(s)!;
  const first = passSteps(s).find((p) => p.stage === stage)!;
  if (first.repo) s.rerun = { stage, feedback };
  setNext({ s, step: first, mode: 'retry', feedback });
}

function startFixRound(s: TaskState, { feedback, everyRepo = false }: { feedback: string | null; everyRepo?: boolean }): void {
  // A finding about a file no agent changes is yours: it sends no repo back (with only those, the review runs again).
  const findings = findingsToFix(mergedFindings(s.review.verdicts), s.pipeline.reviewLoop).filter((f) => f.yours !== true);
  const names = s.repos.map((r) => r.name);
  const targeted = findings.map((f) => f.repo);
  // A finding without a repo, or with one outside the plan, sends every repo back.
  s.review.fixRepos = !everyRepo && targeted.every((r) => r !== undefined && names.includes(r)) ? names.filter((n) => targeted.includes(n)) : names;
  s.review.lastVerdicts = s.review.verdicts;
  s.review.verdicts = [];
  s.review.round += 1;
  s.review.fixing = true;
  delete s.bugRounds;
  s.review.roundFeedback = feedback;
  setNext({ s, step: firstRunnable({ s, pass: passSteps(s), from: 0 }), mode: 'fix', feedback });
}

/** Leaves the loop: the findings left (within its limits, or all of them when you ship anyway) go to the PR body. */
function passReview(s: TaskState): void {
  s.review.openFindings.push(...mergedFindings(s.review.verdicts));
  s.review.lastVerdicts = s.review.verdicts;
  s.review.verdicts = [];
  s.review.fixing = false;
  s.review.roundFeedback = null;
  const end = s.pipeline.reviewLoop!.end;
  const pass = passSteps(s);
  const after = pass.findIndex((p) => p.stage > end);
  setNext({ s, step: after === -1 ? null : firstRunnable({ s, pass, from: after }), mode: 'initial' });
}

function enterFinish(s: TaskState): void {
  // A pull request's review changes its code only in a fix round: one that passed its first round has nothing to push.
  const worked = s.pipeline.stages.some(onRepos) && s.repos.length > 0 && (s.source.kind !== 'pr' || s.review.round > 1);
  if (worked) {
    s.phase = 'finish';
    s.finishStep = 'commit';
  } else if (s.source.kind === 'pr' && reviewedVerdicts(s).length) {
    s.phase = 'finish';
    offerPost(s, { at: s.updatedAt, otherwise: 'completed' });
  } else finish(s, 'completed');
}

/**
 * What follows the commit: the question whether to push. A pull request's review may say otherwise in its scenario
 * (`pr.push`): keep its fixes local, or push them without asking, which it does only to a pull request that is yours.
 * One that is not says why at the question.
 */
function afterCommit(s: TaskState, at: string): void {
  const pr = s.spec && s.spec.pr;
  const push = pr ? s.pipeline.prPush : undefined;
  if (push === 'local') return finish(s, 'local');
  const theirs = pr && (pr.fork ? 'it comes from a fork' : pr.notYours);
  if (push === 'auto' && !theirs) {
    s.finishStep = 'publish';
    return;
  }
  s.finishStep = 'confirm';
  openCheckpoint(s, 'confirm-push', { at, ...(theirs && { reason: `${theirs}: its fixes go to it only if you push them` }) });
}

/**
 * A pull request's review goes to it as its scenario says (`pr.post`, `pr.postWhen`): by default only once you say so,
 * with what it would post in front of you. One that posts nothing ends with `otherwise`.
 */
/** A pull request's review that pushed its fixes to it. */
const fixesPushed = (s: TaskState): boolean => s.source.kind === 'pr' && Object.keys(s.prs).length > 0;

function offerPost(s: TaskState, { at, otherwise }: { at: string; otherwise: string }): void {
  if (s.pipeline.prPost === 'none') return finish(s, otherwise);
  if (s.pipeline.prPostWhen === 'auto') {
    s.finishStep = 'post';
    return;
  }
  s.finishStep = 'confirm';
  openCheckpoint(s, 'post-review', { at });
}

function finish(s: TaskState, outcome: string): void {
  s.phase = 'done';
  s.status = 'done';
  s.outcome = outcome;
  s.finishStep = null;
  s.next = null;
}

// ---------- what runs next ----------

/** Paths inside the task folder. Agents pass these to each other, never the contents. */
/**
 * What each agent session of a task spent and did, from its log. Claude Code reports a session's cost, turns and tokens
 * as running totals, so each session counts once, at the latest total it reported: a session that never ended (VS Code
 * closed, the host crashed) still counts what it spent up to its last turn.
 */
interface SessionTotals {
  agent: string;
  transcript: string | undefined;
  costUsd: number;
  turns: number;
  tokens: number;
}
function sessionTotals(events: readonly OrchEvent[]): SessionTotals[] {
  const out: SessionTotals[] = [];
  const byId = new Map<string, SessionTotals>();
  for (const e of events) {
    if (e.type !== 'agent_stopped' && e.type !== 'agent_progress') continue;
    const p = e.payload || {};
    const now = { agent: e.agent, transcript: p.transcript, costUsd: Number(p.costUsd) || 0, turns: Number(p.turns) || 0, tokens: Number(p.tokens) || 0 };
    const known = p.sessionId ? byId.get(p.sessionId) : undefined;
    if (known) {
      known.costUsd = Math.max(known.costUsd, now.costUsd);
      known.turns = Math.max(known.turns, now.turns);
      known.tokens = Math.max(known.tokens, now.tokens);
      continue;
    }
    out.push(now);
    if (p.sessionId) byId.set(p.sessionId, now);
  }
  return out;
}
const spentOf = (events: readonly OrchEvent[]): number => sessionTotals(events).reduce((n, x) => n + x.costUsd, 0);

/** The plan the task goes by now: the last one its planner wrote, by its path in the task's folder. */
const latestPlan = (s: TaskState): string | undefined => s.artifacts.filter((a) => a.output === 'plan').pop()?.path;

const TASK_FILES = { events: 'events.ndjson', ticket: 'ticket.md', ticketJson: 'ticket.json', report: 'report.md' };

/** The repos a step works in: its own, or for a `repos` stage every repo of the pass (a fix round: the ones sent back). */
function stepRepos(s: TaskState, step: Step): string[] {
  if (step.repo) return [step.repo];
  // A code stage across all repos leaves out the ones the plan wants tests only for.
  const code = step.stage !== undefined && s.pipeline.stages[step.stage]!.output === 'code';
  const names = s.repos.filter((r) => !(code && r.mode === 'tests_only')).map((r) => r.name);
  return s.review.fixing ? names.filter((n) => s.review.fixRepos.includes(n)) : names;
}

interface ArtifactPathArgs {
  output: Output;
  agent: string;
  round: number;
  repo?: string | undefined;
}

function artifactPath({ output, agent, round, repo }: ArtifactPathArgs): string {
  switch (output) {
    case 'plan':
      return `plan/${agent}.md`;
    case 'verdict':
      return `reviews/r${round}/${agent}.md`;
    case 'readiness':
    case 'audit':
      return `${output}/${agent}.md`;
    case 'code':
    case 'tests':
      return `reports/r${round}/${agent}${repo ? `-${repo}` : ''}.md`;
    default: {
      const unhandled: never = output;
      throw new Error(`unknown output ${unhandled as string}`);
    }
  }
}

type NextAction =
  | { kind: 'done'; outcome: string | undefined }
  | { kind: 'stopped'; checkpoint: Checkpoint | null }
  | { kind: 'checkpoint'; checkpoint: Checkpoint }
  | { kind: 'intake' }
  | { kind: 'running'; step: Step }
  | { kind: 'publish'; repos: string[]; openFindings: Finding[] }
  | { kind: 'post-review' }
  | { kind: 'commit'; repos: string[] }
  | RunAction;

/** What the engine runs next: one agent, with its mode, inputs and where it writes. */
interface RunAction {
  kind: 'run';
  step: Step;
  output: Output;
  mode: NextMode;
  round: number;
  feedback: string | null;
  inputs: string[];
  artifact: string;
}

function nextAction(s: TaskState): NextAction {
  if (s.status === 'done') return { kind: 'done', outcome: s.outcome };
  if (s.status === 'stopped') return { kind: 'stopped', checkpoint: s.checkpoint };
  if (s.checkpoint) return { kind: 'checkpoint', checkpoint: s.checkpoint };
  if (s.phase === 'intake') return { kind: 'intake' };
  if (s.running.length) return { kind: 'running', step: s.running[0]! };
  const repos = s.repos.map((r) => r.name);
  if (s.phase === 'finish') {
    if (s.finishStep === 'post') return { kind: 'post-review' };
    return s.finishStep === 'publish' ? { kind: 'publish', repos, openFindings: s.review.openFindings } : { kind: 'commit', repos };
  }
  const step = s.next!;
  const output = s.pipeline.stages[step.stage]!.output;
  return {
    kind: 'run',
    step,
    output,
    mode: s.nextMode,
    round: s.review.round,
    feedback: s.feedback ?? (s.review.fixing ? (s.review.roundFeedback ?? null) : null),
    inputs: inputsFor({ s, step, output }),
    artifact: artifactPath({ output, agent: step.agent, round: s.review.round, repo: step.repo }),
  };
}

/** For a step that was running when the orchestrator stopped: the run description it would have had. */
function runOf(state: TaskState, step: Step): RunAction {
  const probe = nextAction({ ...state, running: [], next: step, status: 'active', checkpoint: null });
  if (probe.kind !== 'run') throw new Error('cannot rebuild the running step');
  return probe;
}

interface InputsForArgs {
  s: TaskState;
  step: Step;
  output: Output;
}

function inputsFor({ s, step, output }: InputsForArgs): string[] {
  const latest = (pred: (a: TaskState['artifacts'][number]) => boolean): string[] => s.artifacts.filter(pred).map((a) => a.path);
  const plans = latest((a) => a.output === 'plan');
  const inputs = [...s.contextFiles, TASK_FILES.ticket];

  if (output === 'plan') {
    // A re-plan starts from its own previous plan.
    if (s.nextMode === 'replan') inputs.push(...latest((a) => a.output === 'plan' && a.agent === step.agent).slice(-1));
    else inputs.push(...plans);
    return unique(inputs);
  }
  inputs.push(...plans);

  if (output === 'code' || output === 'tests') {
    // Everything earlier stages wrote for this repo in this round, e.g. the developer reports for the tester;
    // a stage across all repos reads every repo's.
    const repos = stepRepos(s, step);
    inputs.push(...latest((a) => a.round === s.review.round && (a.output === 'code' || a.output === 'tests') && (step.repo ? a.repo === step.repo : !a.repo || repos.includes(a.repo))));
    // A fix round's steps read the findings they fix, also one retried after it failed.
    if (s.review.fixing) inputs.push(...s.review.lastVerdicts.map((v) => v.artifact));
  }
  // Verdict stages get the ticket and plan, in a fresh session: fresh context is the point. The diff is added by the
  // engine. A later round also gets its own review of the round before, to check its findings first.
  if (output === 'verdict' && s.review.round > 1) inputs.push(...s.review.lastVerdicts.filter((v) => v.agent === step.agent).map((v) => v.artifact));
  return unique(inputs);
}

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/**
 * The branch a task shares with the other tasks of its group (`oneBranch`), or null: `feat/<KEY>-<group id>`, the same
 * for each of them whatever its plan says. A pull request's review is on that pull request, in no group's branch.
 */
function sharedBranch(s: Pick<TaskState, 'group' | 'source'>): string | null {
  if (!s.group || !s.group.oneBranch || s.source.kind === 'pr') return null;
  const { id, jira } = s.group;
  // A group made from a ticket has the ticket's key for an id already.
  return `feat/${jira ? (id === jira.toLowerCase() ? jira : `${jira}-${id}`) : id}`;
}

/** The start branches chosen per repo, in words: `release/2.x in api, main in web`. */
const startsText = (bases: Record<string, string>): string => Object.entries(bases).map(([repo, branch]) => `${branch} in ${repo}`).join(', ');

/** The branch a pull request's task fixes it on. */
const fixBranch = (taskId: string): string => `claudestrator/${taskId}`;

/**
 * `<type>/<KEY>-<slug>` for a task of an issue (Jira, Linear: whose integrations link a branch by its key; GitHub,
 * GitLab: `api-12`), `<type>/<slug>` otherwise; its group's when that has one for all its tasks. Null until a plan exists.
 */
function branchName(s: TaskState): string | null {
  // A pull request is fixed on a branch of the task's own, which its push sends to the pull request's branch; one only
  // reviewed has none.
  if (s.source.kind === 'pr') return s.pipeline.stages.some(onRepos) ? fixBranch(s.taskId) : null;
  if (!s.plan) return null;
  const shared = sharedBranch(s);
  if (shared) return shared;
  const key = s.source.kind !== 'text' && s.source.kind !== 'confluence' ? `${s.taskId}-` : '';
  return `${s.plan.type}/${key}${s.plan.slug}`;
}

export type { NextAction, RunAction, SessionTotals };
export { latestPlan, bugFixSteps, MAX_EMPTY_ROUNDS, fixesPushed, reviewedVerdicts, waitsForFindings, groupSteps, groupPending, blockingQuestions, onlyHumanFindings, sessionTotals, spentOf, transition, replay, canPush, passSteps, editableFrom, stepRepos, nextAction, runOf, artifactPath, branchName, fixBranch, startsText, sharedBranch, sameStep, unknownRepos, TASK_FILES };
