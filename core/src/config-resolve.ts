// Resolving the merged layers into a Config, reading the files they name, and the cache of what was read.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { INTAKE, SCENARIO_OUTPUT } from './protocol';
import { workDirProblem, type StateLayout } from './state';
import { ENV_FILE, SECRET_PATHS } from './settings';
import type { Agent, Config, CustomScenario, Diagnostic, Output, RepoConfig, ScenarioStep, ServiceConfig, TaskGroup } from './types';
import { flattenSteps } from './steps';
import { parseSubagent } from './subagent';
import { checksOf, conditionOutput, describeCondition, sameBranch } from './conditions';
import type { ConfigLayer, RetiredPolicy, CustomScenarioLayer, Draft, Flags, Inherited, InstructionOp, Layer, Merged, ReadFile, ResolveResult, ScenarioEntry } from './config-types';
import { CONFIG_DIR, CONFIG_FILE, projectConfigFile, readBounded, within } from './config-util';
import { READ_ONLY, SUBAGENT_HAND_OVER, WRITE, builtinScenarioIds } from './config-builtin';
import { LIBRARY_PREFIX, applyFlags, expandHome, isLibraryLayer, loadLayers, mergeLayers } from './config-layers';
import { approvalLines, approvalsFile, loosened, withoutUnapproved } from './config-approval';

/** The policy settings no longer read, by name (`RetiredPolicy`). */
const RETIRED_POLICY: readonly (keyof RetiredPolicy)[] = ['protectedBranches', 'allowNoVerify'];

/**
 * Resolves layers into a config. Pure: the instruction and context files it names come in `readFile`, read beforehand
 * (`readConfig`); without one, a layer that names a file gets a diagnostic for it.
 */
function resolveConfig(layers: Layer[], opts: { flags?: Flags | undefined; readFile?: ReadFile | undefined } = {}): ResolveResult {
  const readFile: ReadFile =
    opts.readFile ??
    ((p) => {
      throw new Error(`${p} was not read`);
    });
  // The files the config is made of besides its layers: instruction and context files.
  const sources = new Set(layers.flatMap((l) => (l.file ? [l.file] : [])));
  const read: ReadFile = (p) => {
    sources.add(p);
    return readFile(p);
  };
  const diags: Diagnostic[] = [];
  const merged = mergeLayers(layers);
  applyFlags({ merged, flags: opts.flags ?? {}, diagnostics: diags });

  subagentFields({ drafts: merged.agents, read, diags });
  const inherited = resolveExtends(merged.agents, diags);
  const agents: Record<string, Agent> = {};
  for (const [name, draft] of merged.agents) {
    const base = inherited.get(name);
    if (!base) continue;
    const enabled = draft.enabled ?? true;
    const level = enabled ? 'error' : 'warning';

    if (!base.description) diags.push({ level: 'error', code: 'missing_description', agent: name, message: `agent "${name}" needs a description (or extends an agent that has one)` });
    if (!base.output) diags.push({ level: 'error', code: 'missing_output', agent: name, message: `agent "${name}" needs an output: plan, code, tests or verdict (or extends an agent that has one)` });

    const own = applyOps({ ops: base.ops, read, onError: (op, err) =>
          diags.push({ level, code: 'instructions_unreadable', agent: name, source: op.source, message: `cannot read instructions for "${name}": ${err}` }) });
    // Instructions that start from a subagent file do not describe the report's json: Claudestrator's own words do.
    const fromSubagent = base.ops.filter((o) => o.mode === 'replace').pop()?.subagent === true;
    const handOver = fromSubagent && base.output ? SUBAGENT_HAND_OVER[base.output] : undefined;
    const instructions = handOver && own.trim() ? `${own}\n\n${handOver}` : own;
    if (enabled && instructions.trim() === '') diags.push({ level: 'warning', code: 'empty_instructions', agent: name, message: `agent "${name}" has no instructions` });
    if (!base.description || !base.output) continue;
    if (base.runs && base.output !== 'code' && base.output !== 'tests') diags.push({ level: 'warning', code: 'runs_ignored', agent: name, message: `"${name}" has runs: ${base.runs}, which only applies to code and tests agents` });

    agents[name] = {
      name,
      enabled,
      lineage: base.lineage,
      description: base.description,
      model: base.model ?? 'inherit',
      // An agent always runs with a list of tools: without one Claude Code would offer every tool it has, among them
      // ones that reach outside the sandbox or run commands the guard never reads.
      tools: base.tools ?? (base.output === 'code' || base.output === 'tests' ? WRITE : READ_ONLY),
      ...(base.disallowedTools && { disallowedTools: base.disallowedTools }),
      ...(base.mcp !== undefined && { mcp: base.mcp }),
      ...(base.mcpServers && { mcpServers: base.mcpServers }),
      ...(base.maxTurns !== undefined && { maxTurns: base.maxTurns }),
      ...(base.effort && { effort: base.effort }),
      ...(base.runs && { runs: base.runs }),
      ...(base.color && { color: base.color }),
      ...(base.sandbox !== undefined && { sandbox: base.sandbox }),
      ...(base.writable && base.writable.length && { writable: base.writable.map((dir) => expandHome(dir)) }),
      output: base.output,
      instructions,
      instructionSources: base.ops.map((o) => ({ mode: o.mode, source: o.source })),
      layers: draft.layers,
    };
  }

  const { scenarios, removed } = resolveScenarios({ merged: merged.scenarios, drafts: merged.agents, agents, diags });
  const custom = resolveCustomScenarios({ merged: merged.scenarios, drafts: merged.agents, agents, diags, read });
  const inCustom = Object.values(custom).flatMap((s) => s.agents.map((st) => st.name));
  const pipeline = resolvePipeline({ pipeline: merged.pipeline, drafts: merged.agents, diags, scenarios, elsewhere: inCustom });
  for (const name of pipeline) {
    const a = agents[name];
    if (a && Object.values(SCENARIO_OUTPUT).includes(a.output)) {
      diags.push({ level: 'error', code: 'report_agent_in_pipeline', agent: name, message: `"${name}" writes a ${a.output} report; list it under scenarios.${a.output}, not in the pipeline` });
    }
  }

  // An agent nothing runs (a library's, not in the pipeline or a scenario) with unreadable instructions is a warning:
  // the rest of the config works, and the agent says so when something starts to use it.
  const used = new Set([...pipeline, ...Object.values(scenarios).flat(), ...inCustom]);
  for (const d of diags) if (d.code === 'instructions_unreadable' && d.agent && !used.has(d.agent)) d.level = 'warning';

  const context = merged.context ?? [];
  for (const file of context) {
    try {
      read(file);
    } catch {
      diags.push({ level: 'warning', code: 'context_missing', source: file, message: `context file ${file} cannot be read; agents will not get it` });
    }
  }

  const baseBranch = merged.baseBranch ?? 'main';
  const repos: Record<string, RepoConfig> = {};
  for (const [name, repo] of merged.repos) {
    const services = Object.entries(repo.services ?? {}).map(([svc, s]): ServiceConfig => ({
      name: svc,
      run: s.run,
      ready: s.ready.port !== undefined ? { port: s.ready.port } : { log: s.ready.log ?? '' },
      timeout: s.timeout ?? DEFAULT_SERVICE_TIMEOUT_S,
      ...(s.stop && { stop: s.stop }),
      env: s.env ?? {},
      inputs: s.inputs ?? [],
      from: merged.serviceFrom[`${name}/${svc}`] === 'user' ? 'user' : 'project',
    }));
    repos[name] = { name, ...(repo.role && { role: repo.role }), path: repo.path ?? name, baseBranch: repo.baseBranch ?? baseBranch, gates: repo.gates ?? [], services, ...(repo.forge && { forge: repo.forge }), ...(repo.worktree && { worktree: repo.worktree }) };
  }
  diags.push(...serviceWarnings({ repos: Object.values(repos), localPorts: merged.policy.localPorts ?? false, platform: process.platform }));
  const retired = RETIRED_POLICY.filter((k) => merged.policy[k] !== undefined);
  if (retired.length) diags.push({ level: 'warning', code: 'retired_policy', message: `${retired.map((k) => `policy.${k}`).join(' and ')} ${retired.length === 1 ? 'is' : 'are'} read no more: Claudestrator commits and pushes only a task's own branch, and agents commit and push nothing; remove ${retired.length === 1 ? 'it' : 'them'} from the config` });

  // A group ticks only instructions that exist; one it names that is gone is left out, not an error.
  const groups: Record<string, TaskGroup> = {};
  for (const [id, g] of Object.entries(merged.groups)) {
    const ticks = g.defaultInstructions ?? [];
    for (const x of ticks.filter((t) => !merged.instructions[t])) diags.push({ level: 'warning', code: 'unknown_instruction', message: `group "${id}" ticks the instruction "${x}", which is not defined; it is left out` });
    const known = ticks.filter((t) => merged.instructions[t]);
    groups[id] = { id, type: g.type, label: g.label, ...(g.jira && { jira: g.jira }), ...(g.instructions && { instructions: g.instructions }), ...(known.length && { defaultInstructions: known }), ...(g.baseBranch && { baseBranch: g.baseBranch }), ...(g.oneBranch && { oneBranch: true }) };
  }

  const errors = diags.filter((d) => d.level === 'error');
  const warnings = diags.filter((d) => d.level === 'warning');
  if (errors.length > 0) return { ok: false, errors, warnings };

  return {
    ok: true,
    warnings,
    config: {
      agents,
      pipeline,
      scenarios,
      custom,
      removedScenarios: removed,
      pipelineSource: merged.pipeline ? merged.pipeline.source : 'agents',
      limits: {
        reviewRounds: merged.limits.reviewRounds ?? 2,
        gateAttempts: merged.limits.gateAttempts ?? 3,
        ...(merged.limits.budgetUsd !== undefined && merged.limits.budgetUsd > 0 && { budgetUsd: merged.limits.budgetUsd }),
        ...(merged.limits.parallelTasks !== undefined && { parallelTasks: merged.limits.parallelTasks }),
      },
      language: merged.language ?? 'English',
      baseBranch,
      intake: { model: merged.intake.model ?? INTAKE.model, effort: merged.intake.effort ?? INTAKE.effort },
      repos,
      jira: { allowedProjects: merged.jira.allowedProjects ?? [] },
      policy: {
        draftPrsOnly: merged.policy.draftPrsOnly ?? true,
        forbidAiAttribution: merged.policy.forbidAiAttribution ?? false,
        sandbox: merged.policy.sandbox ?? true,
        localPorts: merged.policy.localPorts ?? false,
        network: merged.policy.network ?? [],
        writable: merged.policy.writable ?? [],
        checkEnv: merged.policy.checkEnv ?? [],
        protectedChanges: merged.policy.protectedChanges ?? 'ask',
        autoWiden: merged.policy.autoWiden ?? false,
      },
      context,
      git: { mode: merged.gitMode ?? 'branch' },
      groups,
      instructions: Object.fromEntries(Object.entries(merged.instructions).map(([id, x]) => [id, { id, label: x.label, text: x.text }])),
      // A set keeps the repos the config still has: one removed since drops out of it.
      repoSets: Object.fromEntries(Object.entries(merged.repoSets).map(([name, list]) => [name, list.filter((r) => repos[r])])),
      sources: [...sources],
      pluginDirs: [...new Set(layers.flatMap((l) => (l.backendDir ? [l.backendDir] : [])))],
    },
  };
}

interface SubagentFieldsArgs {
  drafts: Map<string, Draft>;
  read: ReadFile;
  diags: Diagnostic[];
}

/**
 * Fills in, from each agent's subagent file, the description, model and tools its config leaves out. A file that
 * cannot be read is left to its instructions to report.
 */
function subagentFields({ drafts, read, diags }: SubagentFieldsArgs): void {
  for (const [name, draft] of drafts) {
    const op = draft.ops.filter((o) => o.subagent).pop();
    if (!op || op.file === undefined) continue;
    let text: string;
    try {
      text = read(op.file);
    } catch {
      continue;
    }
    const { fields, problem } = parseSubagent(text);
    if (problem) diags.push({ level: 'warning', code: 'subagent_frontmatter', agent: name, source: op.file, message: `the subagent file of "${name}" (${op.file}) is read as instructions only: ${problem}` });
    if (fields.name && fields.name !== name) diags.push({ level: 'warning', code: 'subagent_name', agent: name, source: op.file, message: `agent "${name}" uses ${op.file}, whose name is "${fields.name}"` });
    drafts.set(name, {
      ...draft,
      ...(draft.description === undefined && fields.description && { description: fields.description }),
      ...(draft.model === undefined && fields.model && { model: fields.model }),
      ...(draft.tools === undefined && fields.tools && { tools: fields.tools }),
    });
  }
}

/** Walks `extends` for every agent. Agents in a cycle or with a missing base map to nothing. */
function resolveExtends(drafts: Map<string, Draft>, diags: Diagnostic[]): Map<string, Inherited> {
  const done = new Map<string, Inherited | null>();
  const visit = (name: string, stack: string[]): Inherited | null => {
    if (done.has(name)) return done.get(name)!;
    if (stack.includes(name)) {
      const cycle = [...stack.slice(stack.indexOf(name)), name].join(' → ');
      diags.push({ level: 'error', code: 'extends_cycle', agent: name, message: `extends cycle: ${cycle}` });
      for (const member of stack.slice(stack.indexOf(name))) done.set(member, null);
      return null;
    }
    const draft = drafts.get(name)!;
    let base: Inherited = { lineage: [], ops: [] };
    if (draft.extends !== undefined) {
      if (!drafts.has(draft.extends)) {
        diags.push({ level: 'error', code: 'extends_unknown', agent: name, message: `agent "${name}" extends unknown agent "${draft.extends}"` });
        done.set(name, null);
        return null;
      }
      const parent = visit(draft.extends, [...stack, name]);
      if (parent === null) {
        if (!done.has(name)) {
          diags.push({ level: 'error', code: 'extends_invalid_base', agent: name, message: `agent "${name}" extends "${draft.extends}", which cannot be resolved` });
          done.set(name, null);
        }
        return null;
      }
      base = parent;
    }
    const result: Inherited = {
      lineage: [...base.lineage, name],
      description: draft.description ?? base.description,
      model: draft.model ?? base.model,
      tools: draft.tools ?? base.tools,
      disallowedTools: draft.disallowedTools ?? base.disallowedTools,
      mcp: draft.mcp ?? base.mcp,
      mcpServers: draft.mcpServers ?? base.mcpServers,
      maxTurns: draft.maxTurns ?? base.maxTurns,
      effort: draft.effort ?? base.effort,
      runs: draft.runs ?? base.runs,
      color: draft.color ?? base.color,
      sandbox: draft.sandbox ?? base.sandbox,
      writable: draft.writable ?? base.writable,
      output: draft.output ?? base.output,
      ops: [...base.ops, ...draft.ops],
    };
    done.set(name, result);
    return result;
  };
  const out = new Map<string, Inherited>();
  for (const name of drafts.keys()) {
    const r = visit(name, []);
    if (r) out.set(name, r);
  }
  return out;
}

interface ApplyOpsArgs {
  ops: InstructionOp[];
  read: ReadFile;
  onError: (op: InstructionOp, message: string) => void;
}

function applyOps({ ops, read, onError }: ApplyOpsArgs): string {
  let text = '';
  for (const op of ops) {
    let fragment: string;
    if (op.file !== undefined) {
      try {
        fragment = read(op.file);
      } catch (e) {
        onError(op, (e as Error).message);
        continue;
      }
    } else fragment = op.text ?? '';
    if (op.subagent) fragment = parseSubagent(fragment).body;
    // A library's instructions can point at its own files (SQL, templates) wherever the library is kept.
    fragment = fragment.replaceAll('{{dir}}', op.dir).trim();
    if (op.mode === 'replace') text = fragment;
    else if (!fragment) continue;
    else if (!text) text = fragment;
    else text = op.mode === 'append' ? `${text}\n\n${fragment}` : `${fragment}\n\n${text}`;
  }
  return text;
}

interface ResolveScenariosArgs {
  merged: Record<string, ScenarioEntry>;
  drafts: Map<string, Draft>;
  agents: Record<string, Agent>;
  diags: Diagnostic[];
}

/** The agents of each built-in report scenario. They must exist and produce that scenario's report. A removed one has none. */
function resolveScenarios({ merged, drafts, agents, diags }: ResolveScenariosArgs): { scenarios: Record<string, string[]>; removed: string[] } {
  const out: Record<string, string[]> = {};
  const removed: string[] = [];
  for (const [scenario, output] of Object.entries(SCENARIO_OUTPUT)) {
    const entry = merged[scenario];
    if (entry && entry.value === false) removed.push(scenario);
    const names: string[] = entry && Array.isArray(entry.value) ? entry.value : [];
    const seen = new Set<string>();
    for (const name of names) {
      if (!drafts.has(name)) diags.push({ level: 'error', code: 'scenario_unknown_agent', agent: name, source: entry!.source, message: `scenarios.${scenario} names unknown agent "${name}"` });
      else if (agents[name] && agents[name].output !== output) diags.push({ level: 'error', code: 'scenario_wrong_output', agent: name, source: entry!.source, message: `scenarios.${scenario} lists "${name}", which produces ${agents[name].output}, not ${output}` });
      if (seen.has(name)) diags.push({ level: 'error', code: 'scenario_duplicate', agent: name, source: entry!.source, message: `scenarios.${scenario} lists "${name}" more than once` });
      seen.add(name);
    }
    out[scenario] = names;
  }
  // A built-in scenario given in full is a custom scenario like yours; `false` over it removes it the same way.
  for (const id of builtinScenarioIds()) if (!SCENARIO_OUTPUT[id] && merged[id] && merged[id].value === false) removed.push(id);
  return { scenarios: out, removed };
}

/** The custom scenarios among the merged ones: not a built-in report, not removed. */
function customEntries(merged: Record<string, ScenarioEntry>): Record<string, ScenarioEntry & { value: CustomScenarioLayer }> {
  return Object.fromEntries(Object.entries(merged).filter((e): e is [string, ScenarioEntry & { value: CustomScenarioLayer }] => !SCENARIO_OUTPUT[e[0]] && !!e[1].value && typeof e[1].value === 'object' && !Array.isArray(e[1].value)));
}

/** The instruction files the steps of custom scenarios name, as ops (checked and read like an agent's). */
function stepFileOps(merged: Record<string, ScenarioEntry>): InstructionOp[] {
  return Object.values(customEntries(merged)).flatMap((entry) =>
    flattenSteps(entry.value.agents).flatMap(({ step: st }) => (typeof st === 'object' && st.instructions && typeof st.instructions === 'object' ? [{ mode: 'replace', file: path.resolve(entry.dir, st.instructions.file), source: entry.source, dir: entry.dir, layer: entry.source }] : []))
  );
}

interface ResolveCustomScenariosArgs {
  merged: Record<string, ScenarioEntry>;
  drafts: Map<string, Draft>;
  agents: Record<string, Agent>;
  diags: Diagnostic[];
  read: ReadFile;
}

/**
 * Custom scenarios: `{ id: { id, label, description, kind, agents: [{ name, model?, effort?, instructions? }] } }`. Their kind is
 * `deliver` when the agents change code, else the report they all write; `null` while a scenario has no agents.
 */
function resolveCustomScenarios({ merged, drafts, agents, diags, read }: ResolveCustomScenariosArgs): Record<string, CustomScenario> {
  const out: Record<string, CustomScenario> = {};
  for (const [id, entry] of Object.entries(customEntries(merged))) {
    const def = entry.value;
    const steps: ScenarioStep[] = flattenSteps(def.agents).map(({ step: st, parallel, when, loop, approve }) => {
      const blocks = { ...(parallel !== undefined && { parallel }), ...(when && { when }), ...(loop && { loop }), ...(approve && { approve }) };
      if (typeof st === 'string') return { name: st, ...blocks };
      const step: ScenarioStep = { name: st.agent, ...(st.model && { model: st.model }), ...(st.effort && { effort: st.effort }), ...blocks };
      const ins = st.instructions;
      if (typeof ins === 'string') return { ...step, instructions: ins.replaceAll('{{dir}}', entry.dir).trim() };
      if (!ins) return step;
      const file = path.resolve(entry.dir, ins.file);
      try {
        return { ...step, instructions: read(file).replaceAll('{{dir}}', entry.dir).trim(), instructionsFile: file };
      } catch (e) {
        diags.push({ level: 'error', code: 'step_instructions_unreadable', agent: st.agent, source: file, message: `cannot read what "${st.agent}" does in scenario "${id}": ${(e as Error).message}` });
        return { ...step, instructionsFile: file };
      }
    });
    const seen = new Set<string>();
    const kinds = new Set<string>();
    for (const { name } of steps) {
      if (!drafts.has(name)) diags.push({ level: 'error', code: 'scenario_unknown_agent', agent: name, source: entry.source, message: `scenario "${id}" names unknown agent "${name}"` });
      if (seen.has(name)) diags.push({ level: 'error', code: 'scenario_duplicate', agent: name, source: entry.source, message: `scenario "${id}" lists "${name}" more than once` });
      seen.add(name);
      if (agents[name]) kinds.add(Object.values(SCENARIO_OUTPUT).includes(agents[name]!.output) ? agents[name]!.output : 'deliver');
    }
    blockProblems({ id, steps, agents }).forEach(([code, agent, message]) => diags.push({ level: 'error', code, ...(agent && { agent }), source: entry.source, message }));
    if (kinds.size > 1) {
      diags.push({ level: 'error', code: 'scenario_mixed', source: entry.source, message: `scenario "${id}" mixes agents that change code with report agents (${[...kinds].join(', ')}); keep one kind per scenario` });
    }
    out[id] = { id, label: def.label || id, ...(def.description && { description: def.description }), ...(def.intake && Object.keys(def.intake).length && { intake: { ...def.intake } }), ...(prOf(def.pr) && { pr: prOf(def.pr)! }), kind: kinds.size ? [...kinds][0]! : null, agents: steps, source: entry.source };
  }
  return out;
}

/** Outputs that may run at once: they read, and write only their own report. */
const PARALLEL_OUTPUTS: Output[] = ['verdict', 'readiness', 'audit'];

interface BlockProblemsArgs {
  id: string;
  steps: readonly ScenarioStep[];
  agents: Record<string, Agent>;
}

/**
 * What is wrong with the blocks of a scenario's steps, as `[code, agent, message]`: a Parallel of agents that write,
 * a Branch on a step that does not come before it or reports no such result, a Loop that is not one block or does not
 * end with a review.
 */
function blockProblems({ id, steps, agents }: BlockProblemsArgs): [string, string | undefined, string][] {
  const out: [string, string | undefined, string][] = [];
  const output = (name: string): Output | undefined => agents[name]?.output;
  for (const st of steps) {
    const o = output(st.name);
    if (st.parallel !== undefined && o && !PARALLEL_OUTPUTS.includes(o)) out.push(['parallel_writes', st.name, `scenario "${id}" runs "${st.name}" in a Parallel, but it writes ${o}: only reviewers, readiness and audit agents run at once`]);
    if (st.when) {
      const i = steps.indexOf(st);
      const from = steps.findIndex((x) => sameBranch(x.when, st.when));
      // Each check of the condition, on its own step: one before the branch, whose output that check reads.
      for (const { on, check } of checksOf(st.when.on, st.when.if)) {
        const source = steps.findIndex((x) => x.name === on);
        const so = output(on);
        if (source === -1 || source >= Math.min(i, from)) out.push(['branch_source', st.name, `scenario "${id}" branches on "${on}", which is not a step before the branch`]);
        else if (so && !conditionOutput(check).includes(so)) out.push(['branch_condition', st.name, `scenario "${id}" asks for ${describeCondition(on, check)}, but "${on}" writes ${so}`]);
      }
      if (st.loop || st.parallel !== undefined) out.push(['branch_nested', st.name, `scenario "${id}": a Branch holds only agents, not a Loop or a Parallel`]);
    }
  }
  const looped = steps.map((st, i) => (st.loop ? i : -1)).filter((i) => i !== -1);
  if (looped.length) {
    if (looped[looped.length - 1]! - looped[0]! + 1 !== looped.length) out.push(['loop_twice', undefined, `scenario "${id}" has more than one Loop; it may have one`]);
    const last = steps[looped[looped.length - 1]!]!;
    if (output(last.name) && output(last.name) !== 'verdict') out.push(['loop_without_review', last.name, `scenario "${id}" has a Loop that ends with "${last.name}", not a reviewer: a Loop runs again until the reviewers at its end approve`]);
  }
  return out;
}

interface ResolvePipelineArgs {
  pipeline: Merged['pipeline'];
  drafts: Map<string, Draft>;
  diags: Diagnostic[];
  scenarios?: Record<string, string[]> | undefined;
  elsewhere?: string[] | undefined;
}

/** `elsewhere`: agents a custom scenario runs, so they are not reported as never running. */
function resolvePipeline({ pipeline, drafts, diags, scenarios = {}, elsewhere = [] }: ResolvePipelineArgs): string[] {
  const inScenario = new Set(Object.values(scenarios).flat());
  const used = new Set([...inScenario, ...elsewhere]);
  // An agent only a library defines is there to be picked (for a scenario, or into the pipeline), not run by default.
  const fromLibraryOnly = (d: Draft): boolean => d.layers.length > 0 && d.layers.every(isLibraryLayer);
  const names = pipeline ? pipeline.names : [...drafts.keys()].filter((n) => !inScenario.has(n) && !fromLibraryOnly(drafts.get(n)!));
  const source = pipeline && pipeline.source;
  const seen = new Set<string>();
  for (const name of names) {
    if (!drafts.has(name)) diags.push({ level: 'error', code: 'pipeline_unknown_agent', agent: name, source, message: `pipeline names unknown agent "${name}"` });
    if (seen.has(name)) diags.push({ level: 'error', code: 'pipeline_duplicate', agent: name, source, message: `pipeline lists "${name}" more than once` });
    seen.add(name);
  }
  for (const [name, draft] of drafts) {
    if ((draft.enabled ?? true) && !seen.has(name) && !used.has(name) && !fromLibraryOnly(draft)) diags.push({ level: 'warning', code: 'not_in_pipeline', agent: name, message: `agent "${name}" is enabled but not in the pipeline, so it never runs` });
    const libs = draft.layers.filter(isLibraryLayer);
    if (libs.length > 1) diags.push({ level: 'warning', code: 'library_conflict', agent: name, message: `agent "${name}" is defined in ${libs.map((l) => l.slice(LIBRARY_PREFIX.length)).join(' and ')}; the last one wins` });
  }
  return names;
}

const statsOf = (files: string[]): Promise<(fs.Stats | null)[]> => Promise.all(files.map((f) => fs.promises.stat(f).then((st) => st, () => null)));
/** Size and mtime of each file, '' for one that is not there: equal signatures, the same config. */
const signature = (files: string[], stats: (fs.Stats | null)[]): string => stats.map((st, i) => `${files[i]}:${st ? `${st.size}:${st.mtimeMs}` : ''}`).join('\n');

/** Configs already read, by workspace, home and flags, with the signature of the files they came from. */
const loaded = new Map<string, { signature: string; sources: string[]; result: ResolveResult }>();

/**
 * The config, read again only when one of the files it comes from changed: the engine and the dashboard ask for it on
 * every stage and screen refresh, and reading means parsing every layer and reading every instruction file.
 */
async function loadConfig({ workspace, home, flags }: { workspace: string; home?: string | undefined; flags?: Flags | undefined }): Promise<ResolveResult> {
  const key = JSON.stringify([workspace, home ?? null, flags ?? null]);
  const hit = loaded.get(key);
  if (hit && signature(hit.sources, await statsOf(hit.sources)) === hit.signature) return structuredClone(hit.result);
  const started = Date.now();
  const result = await readConfig({ workspace, home, flags });
  // A config with errors names no files; it is read again next time. Your approvals are part of what it was made from.
  const sources = result.ok ? [...result.config.sources, approvalsFile(home)] : [];
  // A file written while it was being read may have been read as it was before: its signature would be the new one's,
  // and the old config kept until the file changes again. Such a config is not kept: the next read reads it again.
  const stats = await statsOf(sources);
  const fresh = stats.every((st) => !st || st.mtimeMs < started);
  if (result.ok && fresh) loaded.set(key, { signature: signature(sources, stats), sources, result: structuredClone(result) });
  else loaded.delete(key);
  return result;
}

/** A path with its links followed; one that is not there yet, from its nearest folder that is. */
async function realOrSame(p: string): Promise<string> {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; ) {
    try {
      return path.join(await fs.promises.realpath(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}
/** Folders whose files are the system's, not text: `/proc/self/environ` reads as a file of your environment. */
const SYSTEM_DIRS = ['/proc', '/sys', '/dev'];

interface SecretPathArgs {
  abs: string;
  home: string;
  /** The paths of the platform (`path.win32` in a test of Windows). */
  paths?: path.PlatformPath;
}

/**
 * Whether a path is one of SECRET_PATHS (`~/.ssh`, `~/.claude*\/.credentials.json`) or inside one: both with `/`
 * (`C:\Users\me` too), and in any case, as the file systems of Windows and macOS find them.
 */
function secretPath({ abs, home, paths = path }: SecretPathArgs): boolean {
  const slashed = (p: string): string => p.split(paths.sep).join('/');
  return SECRET_PATHS.some((p) => {
    const parts = p.replace(/^~(?=\/)/, () => slashed(home)).split('/');
    const re = new RegExp(`^${parts.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('/')}(/|$)`, 'i');
    return re.test(slashed(abs));
  });
}

interface InstructionFileProblemArgs {
  op: InstructionOp;
  workspace: string;
  home: string;
}

/**
 * Why an agent's instruction file may not be read, or null. Its text goes into the agent's system prompt, so a
 * project's config (a repo someone else wrote) names one inside the workspace, and a library one inside the library;
 * no config names a credential or a system file.
 */
async function instructionFileProblem({ op, workspace, home }: InstructionFileProblemArgs): Promise<string | null> {
  const file = op.file!;
  const real = await realOrSame(file);
  if (SYSTEM_DIRS.some((d) => within(real, d))) return `${file} is a system file, not instructions`;
  if (secretPath({ abs: real, home: await realOrSame(home) }) || secretPath({ abs: path.resolve(file), home })) return `${file} holds credentials, not instructions`;
  // A dotenv file anywhere: the agents may not read it (Claude Code's deny rules), so no config puts it into their prompt.
  if (ENV_FILE.test(path.basename(real)) || ENV_FILE.test(path.basename(file))) return `${file} is a dotenv file, which holds credentials, not instructions`;
  const root = op.layer === 'project' ? workspace : isLibraryLayer(op.layer) ? op.dir : null;
  if (root && !within(real, await realOrSame(root))) return `${file} is outside ${op.layer === 'project' ? 'the workspace' : `the library (${op.dir})`}: ${op.layer === 'project' ? "a project's config names instruction files in the workspace" : 'a library names instruction files in its own folder'}`;
  return null;
}

/**
 * Why this project's config may not name `file` as instructions, or null: the check the config gets before it reads
 * them, for what copies their text elsewhere (a backup, a library), where no check would come after it.
 */
async function projectInstructionsProblem(file: string, { workspace, home }: { workspace: string; home?: string | undefined }): Promise<string | null> {
  return instructionFileProblem({ op: { mode: 'replace', file, source: 'project', dir: path.join(workspace, CONFIG_DIR), layer: 'project' }, workspace, home: home ?? os.homedir() });
}

/** `policy.writable` entries that open your home folder, one above it or the whole disk to sandboxed commands. */
function tooWide(writable: string[], home: string): string[] {
  const homeDir = path.resolve(home);
  return writable.filter((w) => {
    const abs = path.resolve(w.replace(/^~(?=$|[\\/])/, homeDir));
    return abs === path.parse(abs).root || within(homeDir, abs);
  });
}

interface WorkDirErrorsArgs {
  layers: readonly Layer[];
  workspace: string;
  home: string;
  /** The repos' paths as configured, from the workspace. */
  repoPaths: readonly (string | undefined)[];
}

/** What is wrong with `workDir` as the layers say it: named outside your own config, or a folder it may not be. */
function workDirErrors({ layers, workspace, home, repoPaths }: WorkDirErrorsArgs): Diagnostic | null {
  const elsewhere = layers.find((l) => l.name !== 'user' && l.config.workDir !== undefined);
  if (elsewhere) return { level: 'error', code: 'workdir_not_here', ...(elsewhere.file && { source: elsewhere.file }), message: `workDir is set in ${elsewhere.file ?? elsewhere.name}: only your own config (~/.claudestrator/config.yaml) says where the tasks are kept` };
  const mine = layers.find((l) => l.name === 'user' && l.config.workDir !== undefined);
  const dirs = [workspace, ...repoPaths.filter((p): p is string => p !== undefined).map((p) => path.resolve(workspace, p))];
  const problem = mine && workDirProblem({ workDir: mine.config.workDir!, home, dirs });
  return problem ? { level: 'error', code: 'workdir_unsafe', ...(mine.file && { source: mine.file }), message: problem } : null;
}

/** How long a service gets to be ready when its config does not say: a database image pulled for the first time is slow. */
const DEFAULT_SERVICE_TIMEOUT_S = 120;

/**
 * What a repo's services need beside them: on macOS the sandbox the checks run in reaches no local port without
 * policy.localPorts, so a check would not reach its database.
 */
function serviceWarnings({ repos, localPorts, platform }: { repos: readonly RepoConfig[]; localPorts: boolean; platform: string }): Diagnostic[] {
  const named = repos.flatMap((r) => r.services.map((s) => `${r.name}.${s.name}`));
  if (!named.length || localPorts || platform !== 'darwin') return [];
  return [{ level: 'warning', code: 'service_needs_local_ports', message: `services ${named.join(', ')} listen on 127.0.0.1, which the checks reach only with policy.localPorts (Settings → Safety: let commands open local ports)` }];
}

/** Reads the layers, then every instruction and context file they name, then resolves them (`resolveConfig`). */
async function readConfig({ workspace, home, flags }: { workspace: string; home?: string | undefined; flags?: Flags | undefined }): Promise<ResolveResult> {
  const loadedLayers = await loadLayers({ workspace, ...(home && { home }) });
  const { diagnostics, files } = loadedLayers;
  const loadErrors = diagnostics.filter((d) => d.level === 'error');
  if (loadErrors.length) return { ok: false, errors: loadErrors, warnings: diagnostics.filter((d) => d.level === 'warning') };
  // What the project's config loosens, and the checks it brings, count once you approved them: a repo someone else
  // wrote carries that file, and what it says would otherwise run on this machine as it stands.
  const { layers, pending, found } = await withoutUnapproved(loadedLayers.layers, { workspace, home });
  const merged = mergeLayers(layers);
  const homeDir = home ?? os.homedir();
  // A folder that is too wide is an error as written, approved or not.
  const written = mergeLayers(loadedLayers.layers);
  const wide = tooWide(written.policy.writable ?? [], homeDir);
  if (wide.length) {
    const error: Diagnostic = { level: 'error', code: 'writable_too_wide', message: `policy.writable opens ${wide.join(', ')} to sandboxed commands: your home folder, a folder above it or the whole disk. Name the folder a tool writes (~/.cache/go-build)` };
    return { ok: false, errors: [error], warnings: diagnostics.filter((d) => d.level === 'warning') };
  }
  const wideAgents = [...written.agents].map(([name, d]) => ({ name, wide: tooWide(d.writable ?? [], homeDir) })).filter((a) => a.wide.length);
  if (wideAgents.length) {
    const errors: Diagnostic[] = wideAgents.map((a) => ({ level: 'error', code: 'writable_too_wide', agent: a.name, message: `agent "${a.name}" may write ${a.wide.join(', ')}: your home folder, a folder above it or the whole disk. Name the folder it works in` }));
    return { ok: false, errors, warnings: diagnostics.filter((d) => d.level === 'warning') };
  }
  // Where the tasks live is yours to say: a project or library that says it would move them where its author chose.
  const workDirError = workDirErrors({ layers: loadedLayers.layers, workspace, home: homeDir, repoPaths: Object.values(written.repos).map((r) => r.path) });
  if (workDirError) return { ok: false, errors: [workDirError], warnings: diagnostics.filter((d) => d.level === 'warning') };
  // A file no layer may name is not read: it counts as one that cannot be read (an error for an agent that runs).
  const refused = new Map<string, Error>();
  const ops = [...[...merged.agents.values()].flatMap((d) => d.ops), ...stepFileOps(merged.scenarios)];
  for (const op of ops) {
    const problem = op.file !== undefined && !refused.has(op.file) ? await instructionFileProblem({ op, workspace, home: homeDir }) : null;
    if (problem) refused.set(op.file!, new Error(problem));
  }
  const named = [...new Set([...ops.flatMap((op) => (op.file !== undefined ? [op.file] : [])), ...(merged.context ?? [])])];
  const read = new Map(await Promise.all(named.map(async (f): Promise<[string, string | Error]> => [f, refused.get(f) ?? (await readBounded(f).catch((e: Error) => e))])));
  const readFile: ReadFile = (p) => {
    const v = read.get(p);
    if (v === undefined) throw new Error(`${p} was not read`);
    if (v instanceof Error) throw v;
    return v;
  };
  const r = resolveConfig(layers, { flags, readFile });
  if (r.ok) r.config.sources = [...new Set([...files, ...r.config.sources])];
  const unapproved: Diagnostic[] = pending.length
    ? [{ level: 'warning', code: 'project_unapproved', source: projectConfigFile(workspace), message: `the project's config (${CONFIG_DIR}/${CONFIG_FILE}) ${pending.length === 1 ? 'has a setting' : `has ${pending.length} settings`} that ${pending.length === 1 ? 'is' : 'are'} not applied until you approve ${pending.length === 1 ? 'it' : 'them'}: ${approvalLines(pending).join('; ')}` }]
    : [];
  return { ...r, warnings: [...diagnostics, ...loosened(loadedLayers.layers, found), ...unapproved, ...r.warnings] };
}

/**
 * What agents never change, whatever their stage: the workspace's config folder, the task state, and every file the
 * config comes from (library and instruction files may sit inside a repo). An agent that could would turn its own
 * sandbox off or add a gate the next stage runs, and that change never shows in a diff.
 */
function protectedPaths({ workspace, layout, config }: { workspace: string; layout: StateLayout; config: Pick<Config, 'sources'> }): string[] {
  // All of the state folder but the worktrees, where agents work: what Claudestrator itself writes there (the checks' logs too).
  const state = [layout.tasks, layout.current, layout.gates, layout.services, layout.snapshots, layout.own];
  return [...new Set([path.join(workspace, CONFIG_DIR), ...state, ...config.sources.map((f) => path.resolve(f))])];
}

/**
 * A config as the dashboard gets it: the services without their variables, which may hold a password (a database's
 * URL) and which no page shows; the phone's page reads the same answer through a tunnel.
 */
function withoutServiceEnv(config: Config): Config {
  return { ...config, repos: Object.fromEntries(Object.entries(config.repos).map(([name, r]) => [name, { ...r, services: r.services.map((sv) => ({ ...sv, env: {} })) }])) };
}

/** A config layer as the dashboard gets it: its services without their variables, as withoutServiceEnv. */
function layerWithoutServiceEnv(layer: ConfigLayer): ConfigLayer {
  if (!layer.repos) return layer;
  const repos = Object.fromEntries(Object.entries(layer.repos).map(([name, r]) => [name, r.services ? { ...r, services: Object.fromEntries(Object.entries(r.services).map(([id, sv]) => [id, { ...sv, env: {} }])) } : r]));
  return { ...layer, repos };
}

/** A scenario's `pr` as it differs from the defaults (ask before a push; inline comments; ask before posting), or null. */
function prOf(pr: CustomScenarioLayer['pr']): CustomScenario['pr'] | null {
  if (!pr) return null;
  const out: NonNullable<CustomScenario['pr']> = {
    ...(pr.push && pr.push !== 'confirm' && { push: pr.push }),
    ...(pr.post && pr.post !== 'inline' && { post: pr.post }),
    ...(pr.postWhen === 'auto' && { postWhen: 'auto' as const }),
  };
  return Object.keys(out).length ? out : null;
}

export { resolveConfig, loadConfig, projectInstructionsProblem, secretPath, serviceWarnings, protectedPaths, withoutServiceEnv, layerWithoutServiceEnv };
