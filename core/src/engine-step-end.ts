// The end of an agent's step: its checks (gates) in the repos it worked in, its report read and corrected, and the step
// recorded as completed with its plan, verdict or report.
import * as path from 'path';
import { artifactPath, branchName, sharedBranch, unknownRepos } from './machine';
import { humanFinding } from './protected';
import { GitRepo, taskRepos } from './git';
import { activeGates, rememberRuns, runGates, type RepoGates } from './gates';
import { parseStageReport, type StageReport } from './prompt';
import { widened, wideningFor } from './widen';
import type { TurnResult } from './runner';
import type { TaskService } from './store';
import type { Launcher } from './sandbox';
import type { Repos } from './engine-repos';
import type { PrepareServicesArgs, ServiceEnv } from './engine-services';
import type { Stoppable } from './publisher';
import { REPORT_OUTPUTS, blockedBy, workOf, type ReadReport, type StepRun, type StepSession } from './engine-step-types';
import type { Logs } from './engine-shared';
import type { Config, EventBody, GatesStatus } from './types';
import type { DispatchResult } from './store';
import type { StateLayout } from './state';

/** How often a report that does not read goes back to the agent to correct. */
const REPORT_RETRIES = 2;

export interface CompleteStepArgs {
  parsed: ReadReport;
  gates: 'none' | 'pass' | 'fail';
  emptyDiff: boolean;
}

/** What the end of a step reads of the engine. */
export interface StepEndContext extends Logs {
  readonly workspace: string;
  readonly layout: StateLayout;
  readonly svc: TaskService;
  /** The tasks whose repos are prepared on the task branch. */
  readonly prepared: Set<string>;
  dispatch(taskId: string, body: EventBody): Promise<Extract<DispatchResult, { ok: true }>>;
  stoppable(taskId: string): Stoppable;
  stopped(taskId: string): Promise<boolean>;
  sandboxFor(config: Config, allowWrite: string[], opts?: { git?: boolean; runsOutside?: string[] }): Launcher | undefined;
  runsOutside(dirs: string[]): Promise<string[]>;
  prepareServices(args: PrepareServicesArgs): Promise<ServiceEnv>;
  writeReport(taskId: string, language?: string): Promise<void>;
  workedOnRepos: Repos['workedOnRepos'];
  withStartBase: Repos['withStartBase'];
  basesMissing: Repos['basesMissing'];
  branchTaken: Repos['branchTaken'];
}

export class StepEnd {
  constructor(private readonly ctx: StepEndContext) {}

  /**
   * The step's checks, in each repo it worked in, until they pass, the agent cannot fix them, or its attempts are
   * spent; red ones go back to the agent. What they came to, or null when the step ended (stopped, or it failed).
   */
  async stepGates(run: StepRun, ss: StepSession): Promise<'none' | 'pass' | 'fail' | null> {
    const { taskId, step, stage, label, key, state, repoDir, workRepos } = run;
    let { config } = run;
    // The repos whose checks run after this step: its own, or every repo a `repos` stage worked in.
    const targets = (stage.scope === 'repo' ? [{ name: step.repo as string, dir: repoDir }] : workRepos).filter((r): r is { name: string; dir: string } => Boolean(r.dir && config.repos[r.name] && activeGates(config.repos[r.name]!).length));
    if (!targets.length) return 'none';
    // A pull request that is not yours is someone else's code: its checks (its scripts) do not run on this machine.
    const pr = state.spec && state.spec.pr;
    const theirs = pr && (pr.fork ? 'it comes from a fork' : pr.notYours);
    if (theirs) {
      await this.ctx.svc.record(taskId, { type: 'note', message: `The checks of ${targets.map((r) => r.name).join(', ')} did not run: the pull request is not yours (${theirs}), and they would run its code here` });
      return 'none';
    }
    const where = targets.map((r) => r.name).join(', ');
    const runsOutside = await this.ctx.runsOutside(targets.map((r) => r.dir));
    for (let attempt = 1; ; attempt++) {
      const runs: RepoGates[] = [];
      const stop = this.ctx.stoppable(taskId);
      try {
        for (const r of targets) {
          run.live({ phase: 'gates', step, key, text: `Running gates in ${r.name}` });
          // The checks see the repo as a commit would: without Claude Code's empty staging folders, which its
          // session makes again before its next command.
          await new GitRepo(r.dir).removeWriteStaging();
          // "Only if changed" compares with the base this task's branch started from; so do the services' files.
          const repo = { ...config.repos[r.name]!, baseBranch: taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state, config, names: [r.name] })[0]!.base };
          if (repo.services.length) run.live({ phase: 'gates', step, key, text: `Starting the services of ${r.name}` });
          const services = await this.ctx.prepareServices({ taskId, repo, dir: r.dir, signal: stop.signal });
          if ('problem' in services) {
            runs.push({ repo: r.name, status: 'fail', results: [{ repo: r.name, gate: '(services)', status: 'fail', unfixable: services.problem }], summary: `FAIL ${r.name} services: ${services.problem}` });
            continue;
          }
          runs.push(
            await runGates({
              repo,
              dir: r.dir,
              logDir: path.join(this.ctx.svc.dir(taskId), 'gates', `r${state.review.round}`),
              onGate: (name) => run.live({ phase: 'gates', step, key, text: `Gate "${name}" in ${r.name} (attempt ${attempt})` }),
              signal: stop.signal,
              launch: this.ctx.sandboxFor(config, [r.dir], { runsOutside }),
              keepEnv: config.policy.checkEnv,
              env: services.env,
            })
          );
          await rememberRuns(this.ctx.layout.gates, runs[runs.length - 1]!);
          if (await this.ctx.stopped(taskId)) return null;
        }
      } finally {
        stop.release();
      }
      const g: { status: GatesStatus; summary: string; results: { gate: string; status: GatesStatus; ms: number | undefined }[] } = {
        status: runs.some((x) => x.status === 'fail') ? 'fail' : runs.some((x) => x.status === 'pass') ? 'pass' : 'skipped',
        summary: runs.map((x) => x.summary).join('\n'),
        results: runs.flatMap((x) => x.results.map(({ gate, status, ms }) => ({ gate: runs.length > 1 ? `${x.repo} · ${gate}` : gate, status, ms }))),
      };
      await this.ctx.svc.record(taskId, { type: 'gates_ran', agent: step.agent, ...(step.repo ? { repo: step.repo } : { repos: targets.map((r) => r.name) }), status: g.status, attempt, summary: g.summary });
      run.emitItem({ type: 'gates', status: g.status, attempt, summary: g.summary, results: g.results });
      if (g.status !== 'fail') return g.status === 'pass' ? 'pass' : 'none';
      // A local port a check needs, where the policy opens it by itself: the checks again, at no attempt of the agent's.
      const ports = runs.some((x) => x.results.some((r) => r.needsLocalPorts)) && wideningFor({ needs: { network: [], writable: [], localPorts: true }, policy: config.policy, home: '/', events: await this.ctx.svc.events(taskId) });
      if (ports) {
        const { state: now } = await this.ctx.dispatch(taskId, { type: 'sandbox_widened', agent: step.agent, ...(step.repo && { repo: step.repo }), ...ports });
        config = widened(config, now);
        run.config = config;
        attempt--;
        continue;
      }
      // A check the agent cannot fix (out of time, its folder missing) goes to you at once, not into paid turns.
      const unfixable = runs.some((x) => x.results.some((r) => r.status === 'fail' && r.unfixable));
      if (attempt >= config.limits.gateAttempts || unfixable || blockedBy(run, ss.t)) return 'fail';
      const red = runs.filter((x) => x.status === 'fail').map((x) => x.repo).join(', ');
      ss.say(`Gates failed in ${red} (attempt ${attempt} of ${config.limits.gateAttempts}). Fix the causes below. Do not weaken, skip or delete tests or lint rules. Then reply with your full report again.\n\n${g.summary}`);
      run.live({ phase: 'agent', step, key, text: `${label} is fixing red gates in ${where.includes(',') ? red : where}` });
      const fixed = await ss.turn();
      if (!fixed) return null;
      if (!fixed.ok) {
        await run.fail(fixed.error || 'the agent failed while fixing gates');
        return null;
      }
    }
  }

  /**
   * The step's report, read and checked; one that does not read goes back to the agent to correct, twice at most. Null
   * when the step ended (stopped, or it failed).
   */
  async stepReport(run: StepRun, ss: StepSession): Promise<ReadReport | null> {
    const { step, label, key } = run;
    let parsed = await this.checkReport(run, ss.t);
    for (let i = 0; !parsed.ok && i < REPORT_RETRIES; i++) {
      run.live({ phase: 'agent', step, key, text: `${label} is correcting its report` });
      ss.say(`Your report could not be read: ${parsed.error}. Reply again with the complete, corrected report.`);
      const corrected = await ss.turn();
      if (!corrected) return null;
      if (!corrected.ok) {
        await run.fail(corrected.error || 'the agent failed while correcting its report');
        return null;
      }
      parsed = await this.checkReport(run, corrected);
    }
    if (!parsed.ok) {
      await run.fail(`report still invalid after ${REPORT_RETRIES} corrections: ${parsed.error}`);
      return null;
    }
    return parsed;
  }

  /**
   * A turn's report as the step's output reads it. A plan for repos this workspace does not have is a report to correct,
   * like one that does not parse: the state machine would refuse it, and the task would stop with nothing the agent
   * could fix. So is a plan whose branch is there already: the task would carry on from that branch's commits, and its
   * PR would hold them.
   */
  async checkReport({ state, stage, config }: StepRun, t: TurnResult): Promise<StageReport> {
    const r = parseStageReport({ output: stage.output, text: t.report, structured: t.structured });
    if (!r.ok || !r.plan) return r;
    const unknown = unknownRepos(state, r.plan.repos);
    if (unknown.length) {
      // Ones the workspace has, but not for this task: you limited it to some.
      const kept = unknown.filter((name) => config.repos[name]);
      if (kept.length) return { ok: false, error: `the plan changes repos the user keeps out of this task (${kept.join(', ')}); it may change only ${state.knownRepos.join(', ')}` };
      const known = state.knownRepos.length ? `name them as configured: ${state.knownRepos.join(', ')}` : 'name them by their folders in the workspace';
      return { ok: false, error: `the plan names repos this workspace does not have (${unknown.join(', ')}); ${known}` };
    }
    const worked = await this.ctx.workedOnRepos(state);
    // The start you chose holds where origin has it; a repo the plan names no base for starts from the group's
    // branch, where origin has it.
    if (!state.plan || !worked) r.plan.repos = await this.ctx.withStartBase(state, config, r.plan.repos);
    // A base the planner names is one origin has: the branch starts from it, and the PR goes into it.
    const noBase = await this.ctx.basesMissing(state, config, r.plan.repos);
    if (noBase.length) return { ok: false, error: `origin has no branch ${noBase.map((x) => `${x.baseBranch} (in ${x.name})`).join(', ')}; name a branch origin has as baseBranch, or leave it out to start from the repo's base` };
    // A plan after the task has worked in its repos (a second planner, one in the review loop) keeps the branch that
    // work is on: a new slug would leave the work behind on the old one, uncommitted. So does each repo's base, which
    // that branch was made from.
    if (state.plan && worked) {
      r.plan.type = state.plan.type;
      r.plan.slug = state.plan.slug;
      r.plan.repos = r.plan.repos.map(({ baseBranch, ...x }) => {
        const was = state.repos.find((y) => y.name === x.name);
        const base = was ? was.baseBranch : baseBranch;
        return base ? { ...x, baseBranch: base } : x;
      });
      return r;
    }
    // The branch the group's tasks share is there for the task to go on from.
    if (sharedBranch(state)) return r;
    const branch = branchName({ ...state, plan: r.plan })!;
    const taken = await this.ctx.branchTaken(state, config, branch, r.plan.repos.map((x) => x.name));
    if (taken.length) return { ok: false, error: `the branch ${branch} is there already in ${taken.join(', ')}, with other work on it; choose another slug` };
    return r;
  }

  /** Records the step's report as its artifact and the step as completed, with its plan, verdict or report. */
  async completeStep(run: StepRun, t: TurnResult, { parsed, gates, emptyDiff }: CompleteStepArgs): Promise<void> {
    const { taskId, step, stage, config, state } = run;
    const protectedChanges = await run.kept();
    const forUser = workOf(stage, t)?.forUser ?? [];
    const artifact = artifactPath({ output: stage.output, agent: step.agent, round: state.review.round, repo: step.repo });
    // The artifact reads as before: the report, then its data as a json block (structured output comes apart).
    const text = t.structured !== undefined ? `${t.report}\n\n\`\`\`json\n${JSON.stringify(t.structured, null, 2)}\n\`\`\`` : t.report;
    await this.ctx.svc.writeArtifact(taskId, artifact, text.endsWith('\n') ? text : `${text}\n`);
    await this.ctx.dispatch(taskId, {
      type: 'stage_completed',
      agent: step.agent,
      ...(step.repo && { repo: step.repo }),
      artifact,
      ...(parsed.plan && { plan: parsed.plan }),
      // Which findings are yours is decided here, once, and recorded: the log replays as it was decided.
      ...(parsed.verdict && { verdict: { ...parsed.verdict, findings: parsed.verdict.findings.map((f) => (humanFinding(f) ? { ...f, yours: true } : f)) } }),
      ...(parsed.readiness && { readiness: parsed.readiness }),
      ...(parsed.audit && { audit: parsed.audit }),
      ...(emptyDiff && { emptyDiff: true }),
      ...(protectedChanges.length && { protectedChanges }),
      ...(forUser.length && { forUser }),
      gates,
    });
    // A plan may name repos the task did not work in yet: the next step prepares them (those on the branch stay).
    if (parsed.plan) this.ctx.prepared.delete(taskId);
    if (REPORT_OUTPUTS.has(stage.output)) await this.ctx.writeReport(taskId, config.language);
  }
}
