// The shapes of a config layer as config.yaml writes it, and of the layers while they are merged and resolved.
import type { Config, Diagnostic, Effort, ForgeOverride, Gate, GitMode, Output, Policy, PrPost, PrPush, Runs, TaskGroup, TaskInstruction, WorktreeSetup } from './types';
import type { ScenarioStepLayer } from './steps';

/**
 * A `libraries:` entry: its folder (or .yaml file), or that with `enabled: false` to keep it listed and not load it, and
 * `settings`, your values of a plugin's settings by their paths (plugin.ts): its own file stays as it is.
 */
type LibraryEntry = string | { path: string; enabled?: boolean; settings?: Record<string, unknown> };

type InstructionsInput = string | { mode?: string; file?: string; text?: string };

interface AgentLayer {
  enabled?: boolean;
  /** A Claude Code subagent file (`.claude/agents/<name>.md`): its body is the instructions, its frontmatter fills in what the config leaves out. */
  file?: string;
  extends?: string;
  description?: string;
  model?: string;
  tools?: string[];
  disallowedTools?: string[];
  mcp?: boolean;
  mcpServers?: string[];
  maxTurns?: number;
  effort?: Effort;
  runs?: Runs;
  color?: string;
  sandbox?: boolean;
  writable?: string[];
  output?: Output;
  instructions?: InstructionsInput;
}

interface CustomScenarioLayer {
  label?: string;
  description?: string;
  /** The model and effort that read its tickets, over the config's `intake`. */
  intake?: IntakeLayer;
  /** A pull request's review: what becomes of the fixes its Loop makes. */
  pr?: { push?: PrPush; post?: PrPost; postWhen?: 'auto' | 'confirm' };
  agents: ScenarioStepLayer[];
}

/** The model and effort of the agent that reads a Jira issue or Confluence page through an MCP server. */
interface IntakeLayer {
  model?: string;
  effort?: Effort;
}

type GroupLayer = Omit<TaskGroup, 'id'>;
type InstructionLayer = Omit<TaskInstruction, 'id'>;

interface ServiceLayer {
  run: string;
  ready: { port?: number; log?: string };
  timeout?: number;
  stop?: string;
  env?: Record<string, string>;
  inputs?: string[];
}

interface RepoLayer {
  role?: string;
  path?: string;
  baseBranch?: string;
  gates?: Gate[];
  /** Each one whole from the last layer that names it. */
  services?: Record<string, ServiceLayer>;
  /** `github` or `gitlab`, when origin's host does not say which. */
  forge?: ForgeOverride;
  /** Whole from the last layer that names it. */
  worktree?: WorktreeSetup;
}

/**
 * Policy settings an older config may still have, read for nothing: the engine commits and pushes only a task's own
 * branch, and agents commit and push nothing, so no branch needs protecting and no hook can be skipped. A config with
 * them loads, with a warning.
 */
interface RetiredPolicy {
  protectedBranches?: string[];
  allowNoVerify?: boolean;
}

interface ConfigLayer {
  agents?: Record<string, AgentLayer>;
  pipeline?: string[];
  scenarios?: Record<string, string[] | false | CustomScenarioLayer>;
  /** Folders (or files) of agents and scenarios kept apart from this config, merged in before it. */
  libraries?: LibraryEntry[];
  limits?: { reviewRounds?: number; gateAttempts?: number; budgetUsd?: number; parallelTasks?: number };
  language?: string;
  baseBranch?: string;
  intake?: IntakeLayer;
  repos?: Record<string, RepoLayer>;
  jira?: { allowedProjects?: string[] };
  policy?: Partial<Policy> & RetiredPolicy;
  git?: { mode?: GitMode };
  /** The claudestrator CLI's; the extension leaves it to it. */
  editor?: string;
  /** Your own config's only: the work directory, where each project keeps its tasks and worktrees (state.ts). */
  workDir?: string;
  context?: string[];
  groups?: Record<string, GroupLayer>;
  instructions?: Record<string, InstructionLayer>;
  /** Lists of repos kept under a name, for syncing them together. */
  repoSets?: Record<string, string[]>;
}

interface Layer {
  name: string;
  baseDir: string;
  config: ConfigLayer;
  /** The file it was read from; the built-in layer has none. */
  file?: string | undefined;
  /** A library's: the config that lists it (yours first, when both do). */
  listedBy?: 'user' | 'project' | undefined;
  /** A plugin's with a backend: its folder, where the program it runs is. */
  backendDir?: string | undefined;
}

/** One piece of an agent's instructions: inline text or a file, and how it combines with what came before. */
interface InstructionOp {
  mode: string;
  text?: string;
  file?: string;
  source: string;
  /** The folder of the config that names these instructions: `{{dir}}` in them becomes this path. */
  dir: string;
  /** The layer that names them: `project`, `user`, `library:<name>` or `builtin`. */
  layer: string;
  /** A subagent file (`file:` of the agent): its frontmatter is not instructions. */
  subagent?: true;
}

/** An agent while the layers are merged: its fields so far, before `extends` is followed. */
interface Draft extends Omit<AgentLayer, 'instructions'> {
  ops: InstructionOp[];
  layers: string[];
}

interface ScenarioEntry {
  value: string[] | false | CustomScenarioLayer;
  source: string;
  /** The folder of the config that defines it: its steps' instruction files are named from there. */
  dir: string;
}

interface Merged {
  agents: Map<string, Draft>;
  limits: NonNullable<ConfigLayer['limits']>;
  repos: Map<string, RepoLayer>;
  /** The layer each repo's service came from, by `repo/service`. */
  serviceFrom: Record<string, string>;
  jira: NonNullable<ConfigLayer['jira']>;
  policy: Partial<Policy> & RetiredPolicy;
  scenarios: Record<string, ScenarioEntry>;
  groups: Record<string, GroupLayer>;
  instructions: Record<string, InstructionLayer>;
  repoSets: Record<string, string[]>;
  origins: Record<string, unknown>;
  pipeline?: { names: string[]; source: string };
  language?: string;
  baseBranch?: string;
  intake: IntakeLayer;
  gitMode?: GitMode;
  context?: string[];
}

interface Flags {
  no?: string[] | undefined;
  only?: string[] | undefined;
}

type ReadFile = (file: string) => string;

type ResolveResult = { ok: true; warnings: Diagnostic[]; config: Config } | { ok: false; errors: Diagnostic[]; warnings: Diagnostic[] };

/** An agent after `extends` is followed. */
interface Inherited {
  lineage: string[];
  ops: InstructionOp[];
  description?: string | undefined;
  model?: string | undefined;
  tools?: string[] | undefined;
  disallowedTools?: string[] | undefined;
  mcp?: boolean | undefined;
  mcpServers?: string[] | undefined;
  maxTurns?: number | undefined;
  effort?: Effort | undefined;
  runs?: Runs | undefined;
  color?: string | undefined;
  sandbox?: boolean | undefined;
  writable?: string[] | undefined;
  output?: Output | undefined;
}

export type { LibraryEntry, InstructionsInput, AgentLayer, CustomScenarioLayer, IntakeLayer, GroupLayer, InstructionLayer, RepoLayer, ConfigLayer, RetiredPolicy, Layer, InstructionOp, Draft, ScenarioEntry, Merged, Flags, ReadFile, ResolveResult, Inherited };
