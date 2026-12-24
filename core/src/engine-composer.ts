// Starting a task: what the composer's words mean (a scenario, a source, a start branch, who works at what effort), what
// they would do (`preview`), and the task they make (`create`).
import * as path from 'path';

import { loadConfig, PR_REVIEW } from './config';
import { EFFORTS, REPO_NAME, SCENARIOS } from './protocol';
import { buildPipeline, scenarioKind, reposBeforePlan, takesPr } from './pipeline';
import { branchName, sharedBranch } from './machine';
import { parseInvocation, classifyInput, detectScenario, planFromTicket, projectAllowed, type Classified, type Invocation } from './intake';
import { prFetchRef, prRef } from './forge';
import { GitRepo } from './git';
import { EngineError } from './errors';
import type { TaskService } from './store';
import { attachments } from './attachments';
import type { AttachedFile, ComposerArgs, Preview, Started } from './wire';
import type { Config, Effort, Pipeline, PlanMeta, Source, Spec, TaskGroup, TaskInstruction, TaskState } from './types';
import type { Logs } from './engine-shared';
import type { Repos } from './engine-repos';

/** The scenario the composer's words and choices come to. */
export interface ScenarioChoice {
  scenario: ReturnType<typeof scenarioKind>;
  name: string;
  label?: string;
  detected: boolean;
  source: Classified;
}

/** A custom scenario's own model, effort and instructions per agent. */
export interface ScenarioDefaults {
  model: Record<string, string>;
  effort: Record<string, Effort>;
  instructions: Record<string, string>;
}

/** What the composer reads of the engine. */
export interface ComposerContext extends Logs {
  readonly workspace: string;
  readonly home: string | undefined;
  readonly svc: TaskService;
  config(flags?: { no?: string[] | undefined; only?: string[] | undefined }): Promise<Config>;
  resolveSource: Repos['resolveSource'];
  repoOfPr: Repos['repoOfPr'];
  checkedBase: Repos['checkedBase'];
  withStartBase: Repos['withStartBase'];
  branchTaken: Repos['branchTaken'];
}

interface ResolveScenarioArgs {
  inv: { input: string; key?: string | undefined; scenario?: string | undefined };
  scenario: string | undefined;
  config: Config;
}

interface PrProblemArgs {
  source: Source;
  pipeline: Pick<Pipeline, 'stages' | 'reviewLoop'>;
  scenario: string;
  config: Config;
}

interface ReposWithoutPlanArgs {
  named: string[] | undefined;
  config: Config;
  pipeline: Pick<Pipeline, 'stages'>;
}

interface EffortForArgs {
  config: Config;
  pipeline: Pick<Pipeline, 'stages'>;
  fromText?: Record<string, string> | undefined;
  fromUi?: Record<string, string> | undefined;
  defaults?: Record<string, string> | undefined;
}

export interface ExtrasArgs {
  config: Config;
  group: string | undefined;
  /** The group of the task named by `groupOf`, as that task has it. */
  kept?: TaskGroup | undefined;
  instructions: string[];
}

/** What a task of this source is told about its pipeline: a pull request's review works in its repo, so it lacks no plan. */
const warningsFor = (pipeline: Pick<Pipeline, 'warnings'>, source: Source): Pipeline['warnings'] => pipeline.warnings.filter((w) => source.kind !== 'pr' || w.code !== 'no_plan');

export class Composer {
  constructor(private readonly ctx: ComposerContext) {}

  /**
   * The scenario of a new task: chosen in the composer or with `--scenario`, else read from the words
   * ("перевір готовність…" → readiness, "аудит…" → audit), else deliver. A readiness check takes the Jira issue a
   * sentence names as its source.
   */
  resolveScenario({ inv, scenario, config }: ResolveScenarioArgs) {
    const removed = config.removedScenarios || [];
    const custom = config.custom || {};
    const available = [...SCENARIOS.filter((id) => !removed.includes(id)), ...Object.keys(custom)];
    const explicit = scenario && scenario !== 'auto' ? scenario : inv.scenario;
    if (explicit && !available.includes(explicit)) throw new EngineError('bad_scenario', `there is no scenario "${explicit}" here; choose one of ${available.join(', ')}`);
    // Words can only pick a built-in scenario that is still there; a pull request's link picks its review.
    const detected = detectScenario(inv.input);
    const input = inv.input || inv.key || '';
    const pasted = classifyInput(input, { projects: config.jira.allowedProjects });
    const name = explicit || (pasted.kind === 'pr' && available.includes(PR_REVIEW) ? PR_REVIEW : available.includes(detected) ? detected : 'deliver');
    const kind = scenarioKind(config, name);
    const source = kind === 'readiness' ? classifyInput(input, { embedded: true, projects: config.jira.allowedProjects }) : pasted;
    return { scenario: kind, name, ...(custom[name] && { label: custom[name]!.label }), detected: !explicit && name !== 'deliver', source };
  }

  /**
   * Why a task of this source cannot run this pipeline: a pull request is reviewed on a repo of this workspace by a
   * scenario of reviewers, which may fix what they find in a Loop (its steps that change code run in the fix rounds
   * only); the PR review scenario takes nothing but a pull request. Null when it can.
   */
  async prProblem({ source, pipeline, scenario, config }: PrProblemArgs): Promise<string | null> {
    if (source.kind !== 'pr') return scenario === PR_REVIEW ? 'PR review takes a pull request: paste its link (or #12 for one of the repo the workspace has)' : null;
    if (!takesPr(pipeline)) {
      return `${prRef(source)} is a pull request to review: choose PR review, or a scenario of reviewers (with steps that change code only in a Loop that ends with them, to fix what they find)`;
    }
    if (!(await this.ctx.repoOfPr(source, config))) return `no repo of this workspace has ${source.project} on ${source.host} as its origin: add it in Repos & checks to review its pull requests`;
    return null;
  }

  /**
   * A custom scenario's own model, effort and instructions per agent, as `{ model: { agent: m }, effort: { agent: level },
   * instructions: { agent: text } }`.
   */
  scenarioDefaults(config: Config, name: string): { model: Record<string, string>; effort: Record<string, Effort>; instructions: Record<string, string> } {
    const steps = (config.custom && config.custom[name] && config.custom[name]!.agents) || [];
    return {
      model: Object.fromEntries(steps.filter((st) => st.model).map((st) => [st.name, st.model])) as Record<string, string>,
      effort: Object.fromEntries(steps.filter((st) => st.effort).map((st) => [st.name, st.effort])) as Record<string, Effort>,
      instructions: Object.fromEntries(steps.filter((st) => st.instructions).map((st) => [st.name, st.instructions])) as Record<string, string>,
    };
  }

  /**
   * The repos a task may change: those `--repos` or the composer names, else every configured one. A planner picks its
   * own among them (so none are listed here for its pipeline); without one, the task works in them all.
   */
  reposWithoutPlan({ named, config, pipeline }: ReposWithoutPlanArgs): { ok: true; repos: string[] } | { ok: false; error: string } {
    const configured = Object.keys(config.repos);
    const planned = !reposBeforePlan(pipeline.stages);
    if (planned && !named) return { ok: true, repos: [] };
    const repos = named ?? configured;
    if (!repos.length) return { ok: false, error: 'no plan stage names the repos this pipeline changes: name them with --repos api,web, or add repos in Repos & checks' };
    const unknown = configured.length ? repos.filter((r) => !configured.includes(r)) : repos.filter((r) => !REPO_NAME.test(r));
    if (unknown.length) return { ok: false, error: `--repos names repos this workspace does not have: ${unknown.join(', ')}${configured.length ? ` (configured: ${configured.join(', ')})` : ''}` };
    return { ok: true, repos };
  }

  /** The plan of a pipeline without a planner: the task's repos and a branch for its ticket no other work is on. */
  async planWithoutPlanner(s: TaskState, spec: Spec): Promise<PlanMeta | undefined> {
    // A pull request's review is of its repo, fixed on a branch of the task's own: it needs no plan.
    if (!reposBeforePlan(s.pipeline.stages) || spec.pr) return undefined;
    const config = await this.ctx.config();
    const r = this.reposWithoutPlan({ named: parseInvocation(s.input).repos, config, pipeline: s.pipeline });
    if (!r.ok) throw new EngineError('repos_required', r.error);
    const plan = planFromTicket({ spec, input: s.source.kind === 'text' ? s.source.text : s.input, repos: r.repos });
    plan.repos = await this.ctx.withStartBase(s, config, plan.repos);
    // The branch the group's tasks share is there for the task to go on from.
    if (sharedBranch(s)) return plan;
    for (let n = 2; (await this.ctx.branchTaken(s, config, branchName({ ...s, plan })!, r.repos)).length; n++) plan.slug = `${planFromTicket({ spec, input: '', repos: [] }).slug}-${n}`;
    return plan;
  }

  /** What a composer input would do, without creating anything. */
  async preview({ text = '', auto = false, no = [], key, effort = {}, repos, scenario, base }: ComposerArgs = {}): Promise<Preview> {
    let inv: Invocation;
    try {
      inv = parseInvocation(text);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    const input = inv.input;
    if (!input && !(key || inv.key)) return { ok: true, empty: true };
    const flags = { no: [...new Set([...(inv.flags.no || []), ...no])], ...(inv.flags.only && { only: inv.flags.only }) };
    const r = await loadConfig({ workspace: this.ctx.workspace, ...(this.ctx.home && { home: this.ctx.home }), flags });
    if (!r.ok) return { ok: false, error: r.errors.map((e) => e.message).join('\n') };
    let sc: ScenarioChoice;
    try {
      sc = this.resolveScenario({ inv: { ...inv, input: (input || key || inv.key) as string }, scenario, config: r.config });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    let problem: string | undefined;
    let source: Source;
    try {
      source = await this.ctx.resolveSource(sc.source, r.config, { pr: sc.name === PR_REVIEW });
    } catch (e) {
      source = { kind: 'text', text: input };
      problem = (e as Error).message;
    }
    const pipeline = buildPipeline(r.config, { auto: auto || inv.auto, scenario: sc.name });
    problem = problem || (await this.prProblem({ source, pipeline, scenario: sc.name, config: r.config })) || undefined;
    const { taskId, exists } = await this.ctx.svc.idFor({ taskId: key || inv.key, source, scenario: sc.scenario });
    if (source.kind === 'jira') {
      const allowed = r.config.jira.allowedProjects;
      const project = source.key.split('-')[0]!;
      if (!projectAllowed(source.key, allowed)) problem = `Jira project ${project} is not allowed here (allowed: ${allowed.join(', ')})`;
    }
    if (pipeline.stages.length === 0) problem = problem || (sc.name === 'deliver' ? 'every agent is switched off' : `no agent is on for the ${sc.label || sc.name} scenario`);
    // A pull request's review works in its repo, whatever the scenario's steps.
    const places = source.kind === 'pr' ? ({ ok: true, repos: [] } as const) : this.reposWithoutPlan({ named: repos ?? inv.repos, config: r.config, pipeline });
    if (!places.ok) problem = problem || places.error;
    if (!problem && (base || inv.base)) {
      try {
        if (source.kind === 'pr') throw new EngineError('bad_base', "a pull request's review reads its own branches; leave the start branch out");
        // Only the name while you type: asking origin is for Start.
        await this.ctx.checkedBase(r.config, base || inv.base, { origin: false });
      } catch (e) {
        problem = (e as Error).message;
      }
    }
    let taskEffort: Record<string, string> = {};
    try {
      taskEffort = this.effortFor({ config: r.config, pipeline, fromText: inv.effort, fromUi: effort, defaults: this.scenarioDefaults(r.config, sc.name).effort });
    } catch (e) {
      problem = problem || (e as Error).message;
    }
    return { ok: true, source, taskId, exists, scenario: sc.scenario, scenarioName: sc.name, scenarioDetected: sc.detected, pipeline, effort: taskEffort, warnings: [...r.warnings, ...warningsFor(pipeline, source)].map((w) => w.message), ...(problem && { problem }) };
  }

  /**
   * Merges `--effort` from the text with the composer's per-agent choices into `{ agent: level }` for the task's
   * enabled agents. `*` applies to every one of them; a named agent wins over `*`. `defaults` (a custom scenario's own
   * effort per agent) apply unless the task sets something else.
   */
  effortFor({ config, pipeline, fromText = {}, fromUi = {}, defaults = {} }: EffortForArgs): Record<string, string> {
    const merged = { ...fromText, ...fromUi };
    const agents = pipeline.stages.map((s) => s.agent);
    const out = Object.fromEntries(Object.entries(defaults).filter(([name]) => agents.includes(name)));
    for (const [name, level] of Object.entries(merged)) {
      if (!level) continue;
      if (!EFFORTS.includes(level as Effort)) throw new EngineError('bad_effort', `effort "${level}" is not one of ${EFFORTS.join(', ')}`);
      if (name !== '*' && !config.agents[name]) throw new EngineError('bad_effort', `--effort names unknown agent "${name}"`);
    }
    if (merged['*']) for (const a of agents) out[a] = merged['*'];
    for (const [name, level] of Object.entries(merged)) if (name !== '*' && level && agents.includes(name)) out[name] = level;
    return out;
  }

  /**
   * The group and instructions a task picked, as the config has them now; an id that is gone is an error. A group
   * kept by another task is the config's of its id when there is one, else as that task has it (one made from a ticket).
   */
  extras({ config, group, kept, instructions }: ExtrasArgs): { group?: TaskGroup; instructions: TaskInstruction[] } {
    const g = group ? config.groups[group] : kept ? (config.groups[kept.id] ?? kept) : undefined;
    if (group && !g) throw new EngineError('bad_group', `there is no group "${group}" here any more; pick another`);
    const missing = instructions.filter((id) => !config.instructions[id]);
    if (missing.length) throw new EngineError('bad_instruction', `there is no instruction ${missing.map((id) => `"${id}"`).join(', ')} here any more; pick again`);
    return { ...(g && { group: g }), instructions: instructions.map((id) => config.instructions[id]!) };
  }

  /**
   * The task of this scenario on this pull request that a trigger's start leaves be: one still going, or one that read
   * the commit the pull request is at (read from origin; a Bitbucket one's by its branch, which the task wrote down).
   */
  async reviewedBefore({ source, scenario, config }: { source: Extract<Source, { kind: 'pr' }>; scenario: string; config: Config }): Promise<Started | null> {
    const same = (await this.ctx.svc.list()).flatMap((t) => {
      const s = t.state;
      if (!s || s.source.kind !== 'pr' || (s.scenarioName ?? s.scenario) !== scenario) return [];
      const o = s.source;
      return o.forge === source.forge && o.host.toLowerCase() === source.host.toLowerCase() && o.project.toLowerCase() === source.project.toLowerCase() && o.number === source.number ? [s] : [];
    });
    const going = same.find((s) => s.status !== 'done' && s.status !== 'stopped');
    if (going) return { taskId: going.taskId, created: false, skipped: 'running' };
    const repo = await this.ctx.repoOfPr(source, config);
    const r = repo ? config.repos[repo] : undefined;
    if (!r) return null;
    const known = same.find((s) => s.spec && s.spec.pr)?.spec?.pr;
    const ref = source.forge === 'bitbucket' ? (known ? prFetchRef(source, known) : null) : prFetchRef(source, { head: '' });
    if (!ref) return null;
    const head = (await new GitRepo(path.resolve(this.ctx.workspace, r.path)).gitWith({ timeoutMs: 30000 }, 'ls-remote', 'origin', ref)).stdout.split(/\s/)[0];
    const read = head ? same.find((s) => s.status === 'done' && s.spec && s.spec.pr && s.spec.pr.headSha === head) : undefined;
    return read ? { taskId: read.taskId, created: false, skipped: 'reviewed' } : null;
  }

  async start(args: ComposerArgs & { files?: AttachedFile[] } = {}): Promise<Started> {
    const of = args.group ? undefined : args.groupOf;
    if (of !== undefined && !(await this.ctx.svc.exists(of))) throw new EngineError('no_task', `there is no task "${of}" to take a group from`);
    const kept = of !== undefined ? (await this.ctx.svc.state(of)).group : undefined;
    const r = await this.create(args, (config) => this.extras({ config, group: args.group, kept, instructions: args.instructions ?? [] }));
    await this.ctx.svc.setCurrent(r.taskId);
    return r;
  }

  /**
   * Creates a task, not started, from what the composer says; `extrasOf` gives its group and instructions: the ones the
   * composer picked, or (a ticket's sub-task) its parent's, with the sub-task's key and summary for a title.
   */
  async create({ text = '', auto = false, no = [], key, effort = {}, model = {}, repos, scenario, base, once = false, files = [] }: ComposerArgs & { files?: AttachedFile[] }, extrasOf: (config: Config) => { group?: TaskGroup; instructions: TaskInstruction[]; title?: string; baseBranches?: Record<string, string> }): Promise<Started> {
    const inv = parseInvocation(text);
    if (!inv.input && !(key || inv.key)) throw new EngineError('no_input', 'Describe the task, or paste a Jira key, an issue (#12) or a link to an issue or a Confluence page');
    const flags = { no: [...new Set([...(inv.flags.no || []), ...no])], ...(inv.flags.only && { only: inv.flags.only }) };
    const config = await this.ctx.config(flags);
    const sc = this.resolveScenario({ inv: { ...inv, input: (inv.input || key || inv.key) as string }, scenario, config });
    const source = await this.ctx.resolveSource(sc.source, config, { pr: sc.name === PR_REVIEW });
    if (once && source.kind === 'pr') {
      const seen = await this.reviewedBefore({ source, scenario: sc.name, config });
      if (seen) return seen;
    }
    if (source.kind === 'jira') {
      const allowed = config.jira.allowedProjects;
      const project = source.key.split('-')[0]!;
      if (!projectAllowed(source.key, allowed)) throw new EngineError('project_not_allowed', `Jira project ${project} is not allowed (allowed: ${allowed.join(', ')})`);
    }
    const isAuto = auto || inv.auto;
    const pipeline = buildPipeline(config, { auto: isAuto, scenario: sc.name });
    const notPr = await this.prProblem({ source, pipeline, scenario: sc.name, config });
    if (notPr && pipeline.stages.length) throw new EngineError('pr_review', notPr);
    if (pipeline.stages.length === 0) throw new EngineError('empty_pipeline', sc.name === 'deliver' ? 'Every agent is switched off; turn at least one on' : `No agent is on for the ${sc.label || sc.name} scenario; add one or turn one on in Agents`);
    const places = source.kind === 'pr' ? ({ ok: true, repos: [] } as const) : this.reposWithoutPlan({ named: repos ?? inv.repos, config, pipeline });
    if (!places.ok) throw new EngineError('repos_required', places.error);
    if ((base || inv.base) && source.kind === 'pr') throw new EngineError('bad_base', "a pull request's review reads its own branches; leave the start branch out");
    const baseBranch = await this.ctx.checkedBase(config, base || inv.base);
    const defaults = this.scenarioDefaults(config, sc.name);
    const taskEffort = this.effortFor({ config, pipeline, fromText: inv.effort, fromUi: effort, defaults: defaults.effort });
    const inPipeline = ([name]: [string, string]): boolean => pipeline.stages.some((st) => st.agent === name);
    const stranger = Object.keys(model).find((name) => !config.agents[name]);
    if (stranger) throw new EngineError('bad_model', `there is no agent "${stranger}" to give a model to`);
    const taskModel: Record<string, string> = Object.fromEntries(Object.entries({ ...defaults.model, ...model }).filter(inPipeline));
    const stepInstructions: Record<string, string> = Object.fromEntries(Object.entries(defaults.instructions).filter(inPipeline));
    const extras = extrasOf(config);
    const extra = [...(no.length ? [`--no ${no.join(',')}`] : []), ...(auto && !inv.auto ? ['--auto'] : []), ...(scenario && scenario !== 'auto' && !inv.scenario ? [`--scenario ${scenario}`] : []), ...(baseBranch && !inv.base ? [`--base ${baseBranch}`] : []), ...(repos && source.kind !== 'pr' ? [`--repos ${repos.join(',')}`] : [])].join(' ');
    const started = await this.ctx.svc.start({
      input: extra ? `${text.trim()} ${extra}` : text.trim(),
      source,
      scenario: sc.scenario,
      ...(sc.label && { scenarioName: sc.name, scenarioLabel: sc.label }),
      ...extras,
      ...(baseBranch && { baseBranch }),
      auto: isAuto,
      pipeline,
      config,
      effort: taskEffort as Record<string, Effort>,
      model: taskModel,
      ...(source.kind !== 'pr' && (repos ?? inv.repos) && { onlyRepos: repos ?? inv.repos }),
      files: attachments(files),
      stepInstructions,
      // Only a ticket from Jira, Confluence or Linear is read by an agent; gh and glab read GitHub's and GitLab's.
      ...((source.kind === 'jira' || source.kind === 'confluence' || source.kind === 'linear') && { intake: { ...config.intake, ...(config.custom[sc.name] && config.custom[sc.name]!.intake) } }),
      ...((key || inv.key) && { taskId: key || inv.key }),
    });
    warningsFor(pipeline, source).forEach((w) => this.ctx.log('warn', w.message, started.taskId));
    return { taskId: started.taskId, created: started.created };
  }
}
