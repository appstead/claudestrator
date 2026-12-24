// Turns the resolved config into stages and loop rules. Routing depends on outputs only, never on names.

import { conditionSources, isCheck, sameArm } from './conditions';
import type { Agent, Config, LoopRule, Output, Pipeline, PipelineWarning, ReviewLoop, Runs, ScenarioStep, Scope, Stage, StoredPipeline } from './types';

const isWork = (o: Output): boolean => o === 'code' || o === 'tests';
const REPORT_OUTPUTS: Output[] = ['readiness', 'audit'];

/**
 * Where a stage runs: `repo` once per repo of the plan, `repos` once across all of them, `task` once without a repo.
 * A code or tests agent picks with `runs` (per-repo, all-repos); by default the developer works repo by repo and
 * one tester covers what it did in every repo. A task keeps the scope it started with.
 */
const SCOPE: Partial<Record<Output, Scope>> = { code: 'repo', tests: 'repos' };
const RUNS_SCOPE: Record<Runs, Scope> = { 'per-repo': 'repo', 'all-repos': 'repos' };
/** The part of an agent that decides its stage. An existing task's stage carries its `scope`. */
interface StageSource {
  name: string;
  output: Output;
  runs?: Runs | undefined;
  scope?: Scope | undefined;
}
type PlainStage = Omit<Stage, 'approval'>;
const stageOf = (a: StageSource): PlainStage => ({ agent: a.name, output: a.output, scope: a.scope || (SCOPE[a.output] && ((a.runs && RUNS_SCOPE[a.runs]) || SCOPE[a.output])) || 'task' });
/** A scenario's own Loop over stages `from..to`, with its rule (rounds, limits, severities to fix). */
interface OwnLoop {
  from: number;
  to: number;
  rule: LoopRule;
}
/** Whether a stage works in the plan's repos (and so the task branches, commits and opens PRs). */
const onRepos = (st: { scope: Scope }): boolean => st.scope === 'repo' || st.scope === 'repos';

/** A stage works in repos before any plan stage names them: the task names its repos itself (`--repos`), or works in all. */
function reposBeforePlan(stages: readonly { scope: Scope; output: Output }[]): boolean {
  const firstPlan = stages.findIndex((st) => st.output === 'plan');
  const firstRepo = stages.findIndex(onRepos);
  return firstRepo !== -1 && (firstPlan === -1 || firstRepo < firstPlan);
}

/**
 * `opts.scenario`: `deliver` (default) runs `config.pipeline`; a report scenario runs its own read-only agents; a custom
 * scenario runs its agents as a delivery or as the report they write.
 */
function buildPipeline(config: Config, opts: { scenario?: string | undefined; auto?: boolean | undefined } = {}): Pipeline {
  const scenario = opts.scenario || 'deliver';
  const custom = config.custom && config.custom[scenario];
  if (custom) {
    const p = scenarioPipeline({ config, steps: custom.agents, opts });
    const pr = custom.pr;
    return pr ? { ...p, ...(pr.push && { prPush: pr.push }), ...(pr.post && { prPost: pr.post }), ...(pr.postWhen && { prPostWhen: pr.postWhen }) } : p;
  }
  if (scenario !== 'deliver') return reportPipeline(config, scenario);
  const enabled = config.pipeline.map((n) => config.agents[n]).filter((a): a is Agent => Boolean(a && a.enabled));
  return routed(reviewersAtOnce(enabled.map(stageOf)), { auto: opts.auto, maxRounds: config.limits.reviewRounds });
}

/**
 * In a delivery's list of agents, reviewers next to each other run at once, each in its own session: a Parallel of
 * their own. One left alone (the others turned off or skipped) runs as it did.
 */
function reviewersAtOnce(stages: PlainStage[]): PlainStage[] {
  let group = 0;
  const review = (st: PlainStage | undefined): boolean => st !== undefined && st.output === 'verdict';
  return stages.map((st, i) => {
    if (!review(st) || (!review(stages[i - 1]) && !review(stages[i + 1]))) return st;
    if (!review(stages[i - 1])) group++;
    return { ...st, group };
  });
}

interface ScenarioPipelineArgs {
  config: Pick<Config, 'agents' | 'limits'>;
  steps: readonly Pick<ScenarioStep, 'name' | 'parallel' | 'when' | 'loop' | 'approve'>[];
  opts?: { auto?: boolean | undefined };
}

/**
 * What a custom scenario with these steps runs: the report its agents write, or a delivery routed by their outputs.
 * Turned-off agents are left out. Also what its editor shows of steps not saved yet.
 */
function scenarioPipeline({ config, steps, opts = {} }: ScenarioPipelineArgs): Pipeline {
  const known = steps.flatMap((st) => (config.agents[st.name] ? [{ st, a: config.agents[st.name]! }] : []));
  const report = known.find(({ a }) => REPORT_OUTPUTS.includes(a.output));
  const enabled = known.filter(({ a }) => a.enabled);
  const { approveOf, warnings } = movedApprovals(known);
  // A Parallel left with one agent (the others turned off) is that agent alone.
  const size = (g: number | undefined): number => enabled.filter(({ st }) => st.parallel === g).length;
  const plain: PlainStage[] = enabled.map(({ st, a }) => {
    const approve = approveOf.get(st);
    return { ...stageOf(a), ...(st.parallel !== undefined && size(st.parallel) > 1 && { group: st.parallel }), ...(st.when && { when: st.when }), ...(approve && { approve }) };
  });
  if (report) return { ...reportStages(plain, report.a.output), warnings };
  const looped = enabled.map(({ st }, i) => (st.loop ? i : -1)).filter((i) => i !== -1);
  const loop = looped.length ? { from: looped[0]!, to: looped[looped.length - 1]!, rule: enabled[looped[0]!]!.st.loop! } : undefined;
  const p = routed(plain, { auto: opts.auto, maxRounds: config.limits.reviewRounds, loop });
  p.warnings.push(...warnings);
  // A check on a step that does not run never holds: a branch of that one check alone takes its other arm.
  for (const { st } of enabled) {
    if (!st.when) continue;
    const off = conditionSources(st.when.on, st.when.if).filter((on) => !enabled.some(({ st: x }) => x.name === on));
    const one = isCheck(st.when.if);
    for (const on of off) p.warnings.push({ level: 'warning', code: 'branch_source_off', agent: st.name, message: `"${st.name}" waits on "${on}", which does not run (turned off): ${one ? "its branch's other arm runs" : 'its check of it never holds'}` });
  }
  return p;
}

type BlockStep = Pick<ScenarioStep, 'name' | 'parallel' | 'when' | 'loop' | 'approve'>;

/**
 * Where each You approve waits: after its own step, or, where that agent is turned off, after the step before it in
 * the same block (the rest of its Parallel, its arm of a Branch, its Loop), so the task still stops there for you. One
 * with no step there that runs is dropped, and said so.
 */
function movedApprovals(known: readonly { st: BlockStep; a: Agent }[]): { approveOf: Map<BlockStep, { text?: string }>; warnings: PipelineWarning[] } {
  const approveOf = new Map<BlockStep, { text?: string }>();
  const warnings: PipelineWarning[] = [];
  known.forEach(({ st, a }, k) => {
    if (!st.approve) return;
    if (a.enabled) return void approveOf.set(st, st.approve);
    const to = known
      .slice(0, k)
      .reverse()
      .find(({ st: x, a: y }) => y.enabled && sameArm(x.when, st.when) && Boolean(x.loop) === Boolean(st.loop));
    if (to && !to.st.approve) {
      approveOf.set(to.st, st.approve);
      warnings.push({ level: 'warning', code: 'approve_moved', agent: st.name, message: `"${st.name}" is turned off: the task waits for you after "${to.st.name}" instead` });
    } else if (!to) warnings.push({ level: 'warning', code: 'approve_dropped', agent: st.name, message: `"${st.name}" is turned off and no step before it in its block runs: the task does not wait for you there` });
  });
  return { approveOf, warnings };
}

/** What a scenario runs as: `deliver`, `readiness` or `audit`. A custom scenario without agents counts as a delivery. */
function scenarioKind(config: Pick<Config, 'custom'>, scenario = 'deliver'): string {
  const custom = config.custom && config.custom[scenario];
  return custom ? custom.kind || 'deliver' : scenario;
}

/**
 * The pipeline of a running task after you edited it: `agents` are `{ name, output }` in the new order.
 * Delivery stages are routed again (approval, review loop, warnings); report stages stay task-scoped and read-only.
 */
function taskPipeline(agents: StageSource[], { scenario = 'deliver', auto, maxRounds }: { scenario?: string; auto?: boolean | undefined; maxRounds: number }): Pipeline {
  if (scenario !== 'deliver') return { mode: scenario, scenario, stages: agents.map((a) => ({ ...stageOf(a), scope: 'task', approval: false })), reviewLoop: null, warnings: [] };
  return routed(reviewersAtOnce(agents.map(stageOf)), { auto, maxRounds });
}

/**
 * Whether a pipeline has a scenario's Parallel, Branch, Loop or You approve, which a task's list of agents cannot change.
 * A Parallel of reviewers is no such thing: a list of agents runs reviewers next to each other at once anyway.
 */
const fixedFlow = (p: Pick<StoredPipeline, 'stages' | 'reviewLoop'>): boolean => p.stages.some((st) => (st.group !== undefined && st.output !== 'verdict') || st.when !== undefined || st.approve !== undefined) || Boolean(p.reviewLoop && p.reviewLoop.explicit);

/** Whether an agent with this output can join a task of this scenario. */
const fitsScenario = (output: Output, scenario = 'deliver'): boolean => (scenario === 'deliver' ? !REPORT_OUTPUTS.includes(output) : output === scenario);

interface WarnArgs {
  code: string;
  message: string;
  agent?: string | undefined;
}

function routed(plain: PlainStage[], { auto, maxRounds, loop }: { auto?: boolean | undefined; maxRounds: number; loop?: OwnLoop | undefined }): Pipeline {
  const warnings: PipelineWarning[] = [];
  const stages: Stage[] = plain.map((st, i) => ({
    ...st,
    approval: st.output === 'plan' && !auto && plain.slice(i + 1).some((b) => b.output !== 'plan'),
  }));

  const firstIndex = (pred: (s: Stage) => boolean): number => stages.findIndex(pred);
  const lastIndex = (pred: (s: Stage) => boolean): number => {
    for (let i = stages.length - 1; i >= 0; i--) if (pred(stages[i] as Stage)) return i;
    return -1;
  };
  const warn = ({ code, message, agent }: WarnArgs): void => void warnings.push({ level: 'warning', code, message, ...(agent && { agent }) });

  const plans = stages.filter((s) => s.output === 'plan');
  if (plans.length > 1) warn({ code: 'multiple_plans', message: `more than one plan stage: ${plans.map((s) => s.agent).join(', ')}; each re-plans from the previous plan` });
  const firstPlan = firstIndex((s) => s.output === 'plan');
  if (firstPlan > 0) warn({ code: 'plan_not_first', message: `plan stage "${stages[firstPlan]!.agent}" runs after other stages`, agent: stages[firstPlan]!.agent });

  const firstCode = firstIndex((s) => s.output === 'code');
  const firstTests = firstIndex((s) => s.output === 'tests');
  // With no code stage at all, testing the existing branch is the point (Cover with tests); before one, it is a mistake.
  if (firstTests !== -1 && firstCode !== -1 && firstTests < firstCode) {
    warn({ code: 'tests_without_code', message: `"${stages[firstTests]!.agent}" tests code no stage before it wrote; it will test the existing branch`, agent: stages[firstTests]!.agent });
  }

  const lastVerdict = lastIndex((s) => s.output === 'verdict');
  const firstVerdict = firstIndex((s) => s.output === 'verdict');
  const lastWork = lastIndex((s) => isWork(s.output));
  if (lastVerdict !== -1 && lastWork > lastVerdict) {
    warn({ code: 'unreviewed_work', message: `"${stages[lastWork]!.agent}" runs after the last review, so its changes are never reviewed`, agent: stages[lastWork]!.agent });
  }
  if (firstVerdict !== -1 && firstCode !== -1 && firstVerdict < firstCode) {
    warn({ code: 'verdict_before_code', message: `"${stages[firstVerdict]!.agent}" reviews before any code is written; it reviews the existing branch`, agent: stages[firstVerdict]!.agent });
  }
  if (reposBeforePlan(stages)) {
    warn({ code: 'no_plan', message: 'no plan stage before the agents that change code: they work in the repos the task names (--repos api,web), else in every configured repo, on a branch named after the ticket' });
  }

  let reviewLoop: ReviewLoop | null = null;
  const span = (from: number, to: number) => stages.slice(from, to + 1);
  if (loop) {
    // The scenario's own Loop: its steps, its rounds. It ends with a review (config checks that), else it is no loop.
    const body = span(loop.from, loop.to);
    if (stages[loop.to]!.output === 'verdict' && body.some((s) => isWork(s.output))) {
      const { rounds, until, fix } = loop.rule;
      reviewLoop = { restartAt: loop.from, end: loop.to, fixers: body.filter((s) => isWork(s.output)).map((s) => s.agent), reviewers: body.filter((s) => s.output === 'verdict').map((s) => s.agent), maxRounds: rounds ?? maxRounds, explicit: true, ...(until && { until: { ...until } }), ...(fix && { fix: [...fix] }) };
    } else if (stages[loop.to]!.output !== 'verdict') {
      // Config checks the Loop ends with a reviewer: here it is turned off.
      warn({ code: 'loop_without_review', message: `the Loop ends with "${stages[loop.to]!.agent}", as the reviewer at its end is turned off: no review ends it, so it runs once` });
    } else warn({ code: 'loop_without_work', message: 'the Loop has no agent that changes code before its review, so there is nothing to fix: it runs once' });
  } else {
    // A step of a branch may be skipped, so it never ends the loop the outputs make, nor opens it.
    const end = lastIndex((s) => s.output === 'verdict' && !s.when);
    const restartAt = end === -1 ? -1 : firstIndex((s) => isWork(s.output) && !s.when);
    if (restartAt !== -1 && restartAt < end) {
      const body = span(restartAt, end);
      reviewLoop = { restartAt, end, fixers: body.filter((s) => isWork(s.output)).map((s) => s.agent), reviewers: body.filter((s) => s.output === 'verdict').map((s) => s.agent), maxRounds };
    }
  }

  return { mode: modeOf(stages, reviewLoop), scenario: 'deliver', stages, reviewLoop, warnings };
}

/** Readiness and audit: task-scoped stages one after another, no approval, no review loop, no git. */
function reportPipeline(config: Config, scenario: string): Pipeline {
  const names = (config.scenarios && config.scenarios[scenario]) || [];
  return reportStages(names.map((n) => config.agents[n]).filter((a): a is Agent => Boolean(a && a.enabled)), scenario);
}

function reportStages(agents: (Pick<Agent, 'name' | 'output'> | PlainStage)[], scenario: string): Pipeline {
  const stages: Stage[] = agents.map((a) => ('agent' in a ? { ...a, scope: 'task', approval: false } : { agent: a.name, output: a.output, scope: 'task', approval: false }));
  return { mode: scenario, scenario, stages, reviewLoop: null, warnings: [] };
}

function modeOf(stages: Stage[], loop: ReviewLoop | null): string {
  if (stages.length === 0) return 'intake_only';
  const outputs = new Set(stages.map((s) => s.output));
  if (outputs.size === 1 && outputs.has('plan')) return 'plan_only';
  if (outputs.size === 1 && outputs.has('verdict')) return 'review_only';
  const has = (o: Output): boolean => outputs.has(o);
  if (has('plan') && has('code') && has('tests') && has('verdict') && loop && stages[0]?.output === 'plan') return 'full';
  return 'custom';
}

/** A plain-language outline of a pipeline, as chips for the UI: `[{ text, kind }]`. */
/** A chip of the outline. `kind` says what it is; the rest depends on it. */
interface Chip {
  kind: string;
  text: string;
  agent?: string;
  output?: Output;
  allRepos?: boolean;
  agents?: { agent: string; output: Output }[];
}

/** `pr`: the task reviews a pull request, and ends with the review posted to it once you say so. */
function outline(pipeline: Pick<StoredPipeline, 'stages' | 'reviewLoop' | 'scenario'>, { pr = false }: { pr?: boolean } = {}): Chip[] {
  const out: Chip[] = [];
  const { stages, reviewLoop } = pipeline;
  let i = 0;
  while (i < stages.length) {
    const st = stages[i] as Stage;
    if (reviewLoop && i === reviewLoop.restartAt) out.push({ kind: 'loop-start', text: `review loop · up to ${reviewLoop.maxRounds} round${reviewLoop.maxRounds === 1 ? '' : 's'}` });
    if (st.scope === 'repo') {
      let j = i;
      const block: Stage[] = [];
      while (j < stages.length && (stages[j] as Stage).scope === 'repo') block.push(stages[j++] as Stage);
      out.push({ kind: 'repo-block', text: 'per repo', agents: block.map((b) => ({ agent: b.agent, output: b.output })) });
      i = j;
    } else {
      out.push({ kind: 'stage', agent: st.agent, output: st.output, text: st.agent, ...(st.scope === 'repos' && { allRepos: true }) });
      if (st.approval) out.push({ kind: 'human', text: 'you approve' });
      i++;
    }
    if (reviewLoop && i - 1 === reviewLoop.end) out.push({ kind: 'loop-end', text: 'fix rounds' });
  }
  if (pr && stages.length) out.push({ kind: 'human', text: 'you decide' }, { kind: 'finish', text: 'review posted to the PR' });
  else if (stages.some(onRepos)) out.push({ kind: 'finish', text: 'commit' }, { kind: 'human', text: 'you confirm push' }, { kind: 'finish', text: 'draft PRs' });
  else if ((pipeline.scenario === 'audit' || pipeline.scenario === 'readiness') && stages.length) out.push({ kind: 'finish', text: `${pipeline.scenario} report` });
  return out;
}

/**
 * Whether a pipeline can review a pull request: it has reviewers, and any step that changes code is in the Loop that
 * ends with them, where it runs in the fix rounds only.
 */
function takesPr({ stages, reviewLoop: loop }: Pick<Pipeline, 'stages' | 'reviewLoop'>): boolean {
  const fixes = (output: Output, i: number): boolean => isWork(output) && loop !== null && i >= loop.restartAt && i <= loop.end;
  return stages.some((st) => st.output === 'verdict') && stages.every((st, i) => st.output === 'verdict' || fixes(st.output, i));
}

export type { Chip, StageSource };
export { buildPipeline, fixedFlow, scenarioPipeline, scenarioKind, taskPipeline, fitsScenario, onRepos, reposBeforePlan, takesPr, outline };
