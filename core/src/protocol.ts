// Shared vocabulary of the orchestrator: outputs, checkpoints, event kinds, and the validators
// for what agents hand back (plan and verdict blocks) and for config layers.
// The on-disk formats match the claudestrator CLI and plugin, so both can work on the same tasks.

import type { Audit, AuditFinding, CheckpointId, Effort, Finding, GroupType, IntakeSettings, JsonObject, OrchEvent, Output, ParseResult, PlanMeta, Readiness, ReadinessValue, ReadinessVerdict, ReportSeverity, Runs, Scenario, Severity, CriterionStatus, WorkReport, TestBug, Widening } from './types';

import { PROTECTED_MODES } from './protected';
import { BUTTON_COLOR, PAGE_COLORS, PAGE_THEMES, THEME_COLOR } from './colors';
import { TASK_WAYS } from './task-way';
import { SOUND_LEVELS } from './sounds';
import { SERVER_URL, SSH_HOST } from './remote/tunnel';
import type { TunnelChoice } from './wire';

const TUNNEL_CHOICES: readonly TunnelChoice[] = ['cloudflared', 'ngrok', 'ssh'];
const OUTPUTS: Output[] = ['plan', 'code', 'tests', 'verdict', 'readiness', 'audit'];
/**
 * What a task is for. `deliver` runs the pipeline to draft PRs; the others run read-only agents and end with a report:
 * `readiness` checks a ticket's work against its acceptance criteria, `audit` looks for bugs and bottlenecks.
 */
const SCENARIOS: Scenario[] = ['deliver', 'readiness', 'audit'];
/** The output every agent of a report scenario produces. */
const SCENARIO_OUTPUT: Record<string, Output> = { readiness: 'readiness', audit: 'audit' };
/**
 * Custom scenarios are named in config.yaml next to the built-in ones. Their kind follows from their agents:
 * agents that change code make a delivery (draft PRs), readiness or audit agents make that report.
 */
const SCENARIO_ID = /^[a-z][a-z0-9-]*$/;
/** Severities of audit findings and readiness gaps, worst first. */
const REPORT_SEVERITIES: ReportSeverity[] = ['critical', 'high', 'medium', 'low'];
const CRITERION_STATUSES: CriterionStatus[] = ['met', 'partial', 'not_met', 'unverifiable'];
const INSTRUCTION_MODES = ['replace', 'append', 'prepend'];
/** Reasoning effort, as `claude --effort` accepts it. Omitted: the model's default. */
const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Where a code or tests agent runs: once per repo of the plan, or once across all of them. */
const RUNS: Runs[] = ['per-repo', 'all-repos'];
const AGENT_COLORS = ['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'cyan'];
const AGENT_NAME = /^[a-z][a-z0-9-]*$/;
/**
 * A repo's name: a folder name of its own, since a worktree lives at `worktrees/<task>/<name>` of the project's state folder (state.ts). No separator and
 * no `..`, which would put that folder (and its removal) somewhere else.
 */
const REPO_NAME = /^(?![.-])(?!.*\.\.)[A-Za-z0-9._-]+$/;
/** A task's id: also the name of its folder (`tasks/<id>`), so no separator and nothing that starts with a dot or a dash. */
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLAN_TYPES = ['feat', 'fix', 'chore', 'refactor'];
/** A plan's slug: the end of the branch name. */
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** What a task group is. */
const GROUP_TYPES: GroupType[] = ['epic', 'story', 'group'];
/** A Jira issue key, as a group names it: `PROJ-123`, `MY_PROJ-12` (a project key may have `_`). */
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
const SEVERITIES: Severity[] = ['blocker', 'major', 'minor'];

/** Where a human must decide. Ids are shared with the CLI and the plugin. */
const CHECKPOINT_OPTIONS: Record<CheckpointId, string[]> = {
  'approve-step': ['approve', 'retry', 'stop'],
  'approve-plan': ['approve', 'approve-post', 'change', 'stop'],
  'gate-failure': ['retry', 'continue', 'stop'],
  'agent-failure': ['retry', 'stop'],
  'review-limit': ['continue', 'retry', 'stop'],
  'protected-changes': ['apply', 'retry', 'skip', 'stop'],
  'hook-failure': ['retry', 'stop'],
  'confirm-push': ['push', 'push-comment', 'change', 'local'],
  'post-review': ['post', 'skip'],
  split: ['continue', 'both', 'close'],
};
const JIRA_ONLY_OPTIONS = ['approve-post', 'push-comment'];
/**
 * The answers that send something out: a push and its PRs, a review posted on a PR, a comment on a Jira issue. Only
 * a person gives them; the command line asks for --yes, its skill says to ask the user first.
 */
const PUBLISHING_ANSWERS: Readonly<Partial<Record<CheckpointId, readonly string[]>>> = {
  'confirm-push': ['push', 'push-comment'],
  'post-review': ['post'],
  'approve-plan': ['approve-post'],
};
// Its own keys only: a question named after one of Object's (`constructor`) is no question that publishes.
const publishes = (checkpointId: string, option: string): boolean => Object.hasOwn(PUBLISHING_ANSWERS, checkpointId) && (PUBLISHING_ANSWERS[checkpointId as CheckpointId] ?? []).includes(option);
/** "Apply" of an agent's changes to the repos' settings: Claude Code and VS Code act on them from then on (hooks, MCP servers, tasks). */
const appliesChanges = (checkpointId: string, option: string): boolean => checkpointId === 'protected-changes' && option === 'apply';
/**
 * The answers only a person who saw what they do gives: no session's tool call, and the bot, the command line and
 * another machine's task ask once more. The page shows what "Apply" writes, so it asks again for the publishing ones only.
 */
const needsYes = (checkpointId: string, option: string): boolean => publishes(checkpointId, option) || appliesChanges(checkpointId, option);

/** Informational events: recorded for the UI and the audit trail, they never change state. */
const INFO_EVENT_TYPES = ['agent_stopped', 'agent_progress', 'pr_opened', 'note', 'gates_ran', 'transition_rejected', 'jira_comment'] as const;
const INFO_EVENTS = new Set<string>(INFO_EVENT_TYPES);
type InfoEvent = Extract<OrchEvent, { type: (typeof INFO_EVENT_TYPES)[number] }>;
/** Events that record what happened without changing the task's state. */
const isInfoEvent = (e: OrchEvent): e is InfoEvent => INFO_EVENTS.has(e.type);

const STATE_EVENTS = new Set<string>([
  'task_created', 'intake_completed', 'stage_started', 'stage_completed', 'stage_failed',
  'checkpoint_answered', 'sandbox_widened', 'branch_joined', 'committed', 'commit_failed', 'published', 'review_posted', 'stopped', 'resumed', 'handed_off', 'received', 'pipeline_changed', 'worktree_chosen',
]);

const isBlocking = (f: { severity: string }): boolean => f.severity !== 'minor';

// ---------- a tiny schema checker ----------
// Each checker returns a list of "path: message" strings; empty means valid.

/** Returns "path: message" strings; empty means valid. */
type Check = (v: unknown, p: string) => string[];

const kind = (v: unknown): string => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
const at = (p: string): string => p || '(root)';
/** Callers check `kind(v) === 'object'` first. */
const asRecord = (v: unknown): JsonObject => v as JsonObject;

const T = {
  str: (min = 0, max = Infinity): Check => (v, p) =>
    typeof v !== 'string' ? [`${at(p)}: expected a string, got ${kind(v)}`]
      : v.length < min ? [`${at(p)}: must not be empty`]
        : v.length > max ? [`${at(p)}: at most ${max} characters`] : [],
  bool: (): Check => (v, p) => (typeof v === 'boolean' ? [] : [`${at(p)}: expected true or false, got ${kind(v)}`]),
  int: (min = -Infinity, max = Infinity): Check => (v, p) =>
    !Number.isInteger(v) ? [`${at(p)}: expected a whole number, got ${kind(v)}`]
      : (v as number) < min || (v as number) > max ? [`${at(p)}: must be between ${min} and ${max}`] : [],
  pos: (): Check => (v, p) => (typeof v === 'number' && v > 0 ? [] : [`${at(p)}: expected a positive number`]),
  nonNegative: (): Check => (v, p) => (typeof v === 'number' && v >= 0 ? [] : [`${at(p)}: expected 0 or a positive number`]),
  oneOf: (list: readonly unknown[]): Check => (v, p) => (list.includes(v) ? [] : [`${at(p)}: expected one of ${list.join(', ')}, got ${JSON.stringify(v)}`]),
  re: (re: RegExp, msg: string): Check => (v, p) => (typeof v === 'string' && re.test(v) ? [] : [`${at(p)}: ${msg}`]),
  arr: (item: Check, min = 0, max = Infinity): Check => (v, p) => {
    if (!Array.isArray(v)) return [`${at(p)}: expected a list, got ${kind(v)}`];
    if (v.length < min) return [`${at(p)}: needs at least ${min} item${min === 1 ? '' : 's'}`];
    if (v.length > max) return [`${at(p)}: at most ${max} items, got ${v.length}`];
    return v.flatMap((x, i) => item(x, `${p}[${i}]`));
  },
  rec: (keyCheck: Check, item: Check): Check => (v, p) => {
    if (kind(v) !== 'object') return [`${at(p)}: expected a map, got ${kind(v)}`];
    return Object.entries(asRecord(v)).flatMap(([k, x]) => [...keyCheck(k, p ? `${p}.${k}` : k), ...item(x, p ? `${p}.${k}` : k)]);
  },
  /** `shape` values are checkers; keys ending in `?` are optional. Unknown keys are errors when strict. */
  obj: (shape: Record<string, Check>, { strict = true }: { strict?: boolean } = {}): Check => (value, p) => {
    if (kind(value) !== 'object') return [`${at(p)}: expected an object, got ${kind(value)}`];
    const v = asRecord(value);
    const issues: string[] = [];
    const known = new Set<string>();
    for (const [rawKey, check] of Object.entries(shape)) {
      const optional = rawKey.endsWith('?');
      const key = optional ? rawKey.slice(0, -1) : rawKey;
      known.add(key);
      const sub = p ? `${p}.${key}` : key;
      if (v[key] === undefined) {
        if (!optional) issues.push(`${sub}: required`);
        continue;
      }
      issues.push(...check(v[key], sub));
    }
    if (strict) for (const k of Object.keys(v)) if (!known.has(k)) issues.push(`${p ? `${p}.${k}` : k}: unknown field`);
    return issues;
  },
  any: (...checks: Check[]): Check => (v, p) => {
    const all = checks.map((c) => c(v, p));
    return all.some((x) => x.length === 0) ? [] : all[0] ?? [];
  },
};

const agentName = T.re(AGENT_NAME, 'agent names are lowercase kebab-case and start with a letter');

const instructions = T.any(
  T.str(),
  (v, p) => {
    const issues = T.obj({ 'mode?': T.oneOf(INSTRUCTION_MODES), 'file?': T.str(1), 'text?': T.str() })(v, p);
    if (!issues.length && (asRecord(v).file === undefined) === (asRecord(v).text === undefined)) issues.push(`${at(p)}: instructions need exactly one of file or text`);
    return issues;
  }
);

const AGENT_LAYER: Record<string, Check> = {
  'enabled?': T.bool(),
  'extends?': agentName,
  'description?': T.str(1),
  'model?': T.str(1),
  'tools?': T.arr(T.str(1)),
  'disallowedTools?': T.arr(T.str(1)),
  'mcp?': T.bool(),
  'mcpServers?': T.arr(T.str(1)),
  'maxTurns?': T.int(1),
  'sandbox?': T.bool(),
  'writable?': T.arr(T.str(1)),
  'effort?': T.oneOf(EFFORTS),
  'color?': T.oneOf(AGENT_COLORS),
  'output?': T.oneOf(OUTPUTS),
  'runs?': T.oneOf(RUNS),
  'instructions?': instructions,
  'file?': T.str(1),
};

/** An agent: a subagent file's body is its instructions, so instructions next to it add to them and do not replace them. */
const agentLayer: Check = (v, p) => {
  const issues = T.obj(AGENT_LAYER)(v, p);
  if (issues.length) return issues;
  const a = asRecord(v);
  const ins = a.instructions;
  const replaces = typeof ins === 'string' || (kind(ins) === 'object' && (asRecord(ins).mode ?? 'replace') === 'replace');
  if (a.file !== undefined && ins !== undefined && replaces) issues.push(`${at(p)}: instructions next to a file must add to it: give them mode append or prepend, or leave the file out`);
  return issues;
};

/**
 * A step of a custom scenario: an agent name, or the agent with the model and effort it runs with in this scenario and
 * what it does there, after its own instructions (the text, or a file of it).
 */
const AGENT_STEP = T.any(agentName, T.obj({ agent: agentName, 'model?': T.str(1), 'effort?': T.oneOf(EFFORTS), 'instructions?': T.any(T.str(1), T.obj({ file: T.str(1) })) }));
/**
 * What a branch looks at: one result of a step (`{ audit: high }`, with `on: <step>` when it is not the branch's), or
 * conditions joined: `all: [...]` (and), `any: [...]` (or), `not: <condition>`.
 */
const CONDITION: Check = (v, p) => {
  if (kind(v) !== 'object') return [`${at(p)}: expected a condition such as { verdict: approved }, got ${kind(v)}`];
  const keys = Object.keys(asRecord(v));
  const joined: Record<string, Check> = {
    all: T.obj({ all: T.arr(CONDITION, 2) }),
    any: T.obj({ any: T.arr(CONDITION, 2) }),
    not: T.obj({ not: CONDITION }),
  };
  const join = keys.find((k) => joined[k]);
  if (join) return joined[join]!(v, p);
  const on = { 'on?': agentName };
  const shapes: Record<string, Check> = {
    verdict: T.obj({ verdict: T.oneOf(['approved', 'changes_requested']), ...on }),
    severity: T.obj({ severity: T.oneOf(SEVERITIES), ...on }),
    readiness: T.obj({ readiness: T.oneOf(['ready', 'not_ready', 'needs_check']), ...on }),
    audit: T.obj({ audit: T.oneOf(REPORT_SEVERITIES), ...on }),
    gates: T.obj({ gates: T.oneOf(['pass', 'fail']), ...on }),
  };
  const results = keys.filter((k) => k !== 'on');
  const shape = results.length === 1 && shapes[results[0]!];
  return shape ? shape(v, p) : [`${at(p)}: expected one of ${[...Object.keys(shapes), ...Object.keys(joined)].join(', ')}, got ${results.join(', ') || 'nothing'}`];
};
/** Paths of the checks in a condition that name no step of their own: a branch without `on` may have none. */
function checksWithoutOn(v: unknown, p: string): string[] {
  if (kind(v) !== 'object') return [];
  const c = asRecord(v);
  if (Array.isArray(c.all)) return c.all.flatMap((x, i) => checksWithoutOn(x, `${p}.all[${i}]`));
  if (Array.isArray(c.any)) return c.any.flatMap((x, i) => checksWithoutOn(x, `${p}.any[${i}]`));
  if (c.not !== undefined) return checksWithoutOn(c.not, `${p}.not`);
  return c.on === undefined ? [p] : [];
}
/** Read-only agents that run at once. */
const PARALLEL_STEP = T.obj({ parallel: T.arr(AGENT_STEP, 2) });
/** The task waits for you after the step or block before it: `true`, or what to look at. */
const APPROVE_STEP = T.obj({ approve: T.any(T.str(1), T.oneOf([true])) });
const ARM_STEP: Check = (v, p) => (kind(v) === 'object' && 'approve' in asRecord(v) ? APPROVE_STEP(v, p) : AGENT_STEP(v, p));
/** A branch: `on` is the step its checks look at unless they name their own; without it, every check names one. */
const BRANCH_STEP: Check = (v, p) => {
  const issues = T.obj({ branch: T.obj({ 'on?': agentName, if: CONDITION, 'then?': T.arr(ARM_STEP), 'else?': T.arr(ARM_STEP) }) })(v, p);
  if (issues.length) return issues;
  const b = asRecord(asRecord(v).branch);
  if (b.on !== undefined) return [];
  return checksWithoutOn(b.if, `${p ? `${p}.` : ''}branch.if`).map((x) => `${x}: names no step: give it on: <step>, or give the branch one`);
};
const BLOCKS: Record<string, Check> = {
  parallel: PARALLEL_STEP,
  approve: APPROVE_STEP,
  branch: BRANCH_STEP,
  loop: T.obj({ loop: T.obj({ 'rounds?': T.int(1, 20), 'until?': T.obj({ 'blocker?': T.int(0, 1000), 'major?': T.int(0, 1000), 'minor?': T.int(0, 1000) }), 'fix?': T.arr(T.oneOf(SEVERITIES), 1, 3), steps: T.arr(T.any(AGENT_STEP, PARALLEL_STEP), 1) }) }),
};
/**
 * A step of a custom scenario: an agent (see AGENT_STEP), or a block of them: `parallel: [a, b]`, `branch: { on, if,
 * then, else }`, `loop: { rounds, steps }`; or `approve: <what to look at>` after one.
 */
const SCENARIO_STEP: Check = (v, p) => {
  const block = kind(v) === 'object' && Object.keys(asRecord(v)).find((k) => BLOCKS[k]);
  return block ? BLOCKS[block]!(v, p) : AGENT_STEP(v, p);
};
/** What reads a ticket through an MCP server when no config says otherwise: a short read, which a small model does well. */
const INTAKE: IntakeSettings = { model: 'haiku', effort: 'low' };
/** The model and effort that read a ticket through an MCP server. */
const INTAKE_LAYER = T.obj({ 'model?': T.str(1), 'effort?': T.oneOf(EFFORTS) });
const CUSTOM_SCENARIO = T.obj({ 'label?': T.str(1, 60), 'description?': T.str(), 'intake?': INTAKE_LAYER, 'pr?': T.obj({ 'push?': T.oneOf(['auto', 'confirm', 'local']), 'post?': T.oneOf(['inline', 'summary', 'none']), 'postWhen?': T.oneOf(['auto', 'confirm']) }), agents: T.arr(SCENARIO_STEP) });

/**
 * `readiness` and `audit` list their agents; any other name is a custom scenario. `false` removes one a layer under
 * this one brings (built in, a library, your config).
 */
const scenariosLayer: Check = (v, p) => {
  if (kind(v) !== 'object') return [`${at(p)}: expected a map, got ${kind(v)}`];
  return Object.entries(asRecord(v)).flatMap(([id, x]) => {
    const sub = `${p}.${id}`;
    if (id === 'deliver' || id === 'auto') return [`${sub}: "${id}" is reserved; the delivery pipeline is set with pipeline`];
    if (!SCENARIO_ID.test(id)) return [`${sub}: scenario names are lowercase kebab-case and start with a letter`];
    if (x === false) return [];
    if (SCENARIO_OUTPUT[id]) return T.arr(agentName)(x, sub);
    return CUSTOM_SCENARIO(x, sub);
  });
};

/** What a library.yaml may hold: agents and scenarios, in the shape config.yaml has them. Nothing that is a project's own. */
/** What a setting of a plugin's form holds, and so how the dashboard shows it. */
const PLUGIN_SETTING_TYPES = ['number', 'text', 'boolean', 'severities', 'model', 'effort', 'choice'] as const;

/** A setting's path into its library.yaml: `agents.<id>.<field>…` or `scenarios.<id>.…`, with list indexes as numbers. */
const SETTING_PATH = /^(agents|scenarios)\.[a-z][a-z0-9-]*(\.([A-Za-z][\w-]*|\d+))+$/;

const settingPath = T.re(SETTING_PATH, 'a path into library.yaml, as agents.<id>.<field> or scenarios.<id>.…');

/** A setting of a plugin's form: a `choice` lists its `options`, and no other type has any. */
const PLUGIN_SETTING: Check = (v, p) => {
  const issues = T.obj({ label: T.str(1, 80), path: settingPath, type: T.oneOf(PLUGIN_SETTING_TYPES), 'options?': T.arr(T.str(1, 60), 2, 20), 'help?': T.str(0, 300) })(v, p);
  if (issues.length) return issues;
  const s = asRecord(v);
  if ((s.type === 'choice') === (s.options !== undefined)) return [];
  return [s.type === 'choice' ? `${at(p)}: a choice needs its options` : `${at(p)}: only a choice has options`];
};

/** A plugin's program, relative to its folder: never absolute, never out of it. */
const PLUGIN_SCRIPT = /^(?!\/)(?![A-Za-z]:)(?!.*(^|[\\/])\.\.([\\/]|$))[^\0]{1,200}$/;

const PLUGIN = T.obj({
  name: T.re(AGENT_NAME, 'a plugin name is lowercase kebab-case and starts with a letter'),
  'version?': T.str(1, 40),
  'description?': T.str(0, 500),
  'requires?': T.arr(T.str(1, 60)),
  'triggers?': T.arr(T.obj({ on: T.oneOf(['pr-created']), scenario: T.str(1), 'drafts?': T.bool() })),
  'settings?': T.arr(PLUGIN_SETTING),
  'backend?': T.obj({ script: T.re(PLUGIN_SCRIPT, 'a path inside the plugin\'s folder, such as dist/cli.js'), 'args?': T.arr(T.str(0, 200), 0, 20) }),
  'pages?': T.arr(T.obj({ id: T.re(SCENARIO_ID, 'a page id is lowercase kebab-case and starts with a letter'), title: T.str(1, 40), 'icon?': T.str(1, 30) }), 1, 6),
  'menu?': T.obj({ title: T.str(1, 30), 'icon?': T.str(1, 30) }),
});

/**
 * A library: agents and scenarios, as config.yaml writes them, and (a plugin) its manifest under `plugin`: what it
 * needs of the engine, what starts it, and the settings its page shows. A trigger names a scenario of its own.
 */
function validateLibraryLayer(raw: unknown): string[] {
  if (kind(raw) !== 'object') return [`${at('')}: expected a map, got ${kind(raw)}`];
  const { plugin, ...rest } = asRecord(raw);
  const extra = Object.keys(rest).filter((k) => k !== 'agents' && k !== 'scenarios');
  if (extra.length) return [`a library holds only agents and scenarios, not ${extra.join(', ')} (and a plugin its manifest)`];
  const issues = plugin === undefined ? [] : PLUGIN(plugin, 'plugin');
  if (!issues.length && plugin !== undefined) {
    const own = Object.keys(kind(rest.scenarios) === 'object' ? asRecord(rest.scenarios) : {});
    (asRecord(plugin).triggers as { scenario: string }[] | undefined ?? []).forEach((t, i) => {
      if (!own.includes(t.scenario)) issues.push(`plugin.triggers[${i}].scenario: "${t.scenario}" is not a scenario of this library`);
    });
    const m = asRecord(plugin);
    if (m.pages !== undefined && m.backend === undefined) issues.push('plugin.pages: a plugin with pages needs its backend, the program that serves them');
    const ids = ((m.pages as { id: string }[] | undefined) ?? []).map((pg) => pg.id);
    if (new Set(ids).size !== ids.length) issues.push('plugin.pages: each page needs an id of its own');
    if (m.menu !== undefined && m.pages === undefined) issues.push('plugin.menu: names the side rail\'s item that holds the plugin\'s pages, and this one has none');
  }
  return [...issues, ...validateConfigLayer(rest)];
}

/** The VS Code settings (`claudestrator.*`) the dashboard may change, and what each holds. */
const SETTINGS: Record<string, Check> = {
  claudePath: T.str(),
  claudeConfigDir: T.str(),
  workspaceFolder: T.str(),
  settingSources: T.arr(T.oneOf(['user', 'project', 'local'])),
  askPermissions: T.bool(),
  notifications: T.oneOf(['all', 'needsYou', 'off']),
  sound: T.oneOf(SOUND_LEVELS),
  colors: T.oneOf(PAGE_COLORS),
  theme: T.oneOf(PAGE_THEMES),
  themeColor: T.re(THEME_COLOR, 'a colour as #rrggbb'),
  buttonColor: T.re(BUTTON_COLOR, 'a colour as #rrggbb, or empty'),
  taskWay: T.oneOf(TASK_WAYS),
  telegramTunnel: T.oneOf(TUNNEL_CHOICES),
  // Empty: not filled in yet.
  telegramTunnelHost: (v, p) => (v === '' ? [] : T.re(SSH_HOST, 'an SSH destination: user@host, or a Host of ~/.ssh/config')(v, p)),
  telegramTunnelUrl: (v, p) => (v === '' ? [] : T.re(SERVER_URL, 'an https:// address with a host name and no path')(v, p)),
  telegramTunnelPort: T.int(1024, 65535),
};

/** Problems with a setting the page wants to write: an unknown key, or a value of the wrong shape. */
function validateSetting(key: string, value: unknown): string[] {
  const check = Object.prototype.hasOwnProperty.call(SETTINGS, key) ? SETTINGS[key] : undefined;
  return check ? check(value, key) : [`unknown setting ${key}`];
}

/** Ids of groups and instructions in config.yaml, made from their names. */
const entryId = T.re(SCENARIO_ID, 'ids are lowercase kebab-case and start with a letter');
const INSTRUCTION = T.obj({ label: T.str(1, 80), text: T.str(1) });

/** When a service is ready: a port on 127.0.0.1 that takes a connection, or a line of its output (a regular expression). */
const READY: Check = (v, p) => {
  const issues = T.obj({ 'port?': T.int(1, 65535), 'log?': T.str(1, 500) })(v, p);
  if (issues.length) return issues;
  const r = asRecord(v);
  if ((r.port === undefined) === (r.log === undefined)) return [`${at(p)}: name one of port (a port on 127.0.0.1) or log (a line its output prints)`];
  if (typeof r.log === 'string') {
    try {
      new RegExp(r.log);
    } catch (e) {
      return [`${at(p)}.log: not a regular expression: ${(e as Error).message}`];
    }
  }
  return [];
};
/**
 * A process a repo's checks need beside them (a database, Redis): it starts outside the sandbox before the checks,
 * and stops once no task needs it. `inputs` are the repo's files it reads (a compose file), from the repo's root.
 */
const SERVICE = T.obj({
  run: T.str(1),
  ready: READY,
  'timeout?': T.int(1, 3600),
  'stop?': T.str(1),
  'env?': T.rec(T.re(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a variable name, e.g. TEST_DATABASE_URL'), T.str()),
  'inputs?': T.arr(T.re(/^(?![\\/~]|[A-Za-z]:)(?!(?:.*[\\/])?\.\.(?:[\\/]|$)).+$/, 'a file of the repo, from its root (docker-compose.test.yml), never an absolute path, ~ or ..'), 0, 20),
});
const SERVICE_NAME = T.re(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, 'a service name is letters, digits, ".", "_" and "-", e.g. db');

const GATE = T.obj({ name: T.str(1), cmd: T.str(1), 'enabled?': T.bool(), 'dir?': T.re(/^(?![\\/~]|[A-Za-z]:)(?!(?:.*[\\/])?\.\.(?:[\\/]|$)).+$/, 'dir is a folder of the repo, from its root (packages/web), never an absolute path, ~ or ..'), 'when?': T.re(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^*?[\]{}]+$/, 'when is a folder or file of the repo, from its root (src/ or package.json), without patterns'), 'timeout?': T.int(1, 24 * 60 * 60) });
/** A task's worktree of a repo: files of the repo copied from your checkout, and the commands that make the rest. */
const WORKTREE = T.obj({
  'copy?': T.arr(T.re(/^(?![\\/~]|[A-Za-z]:)(?!(?:.*[\\/])?\.\.(?:[\\/]|$)).+$/, 'copy names files or folders of the repo, from its root (.env.test), never an absolute path, ~ or ..')),
  'setup?': T.arr(T.str(1)),
});
/**
 * A repo's checks, each named once: a check writes its log under its name (gates.ts turns any run of characters other
 * than letters, digits, `.`, `_` and `-` into `_`), and macOS and Windows take Lint and lint for one file.
 */
const GATES: Check = (v, p) => {
  const issues = T.arr(GATE)(v, p);
  if (issues.length) return issues;
  const seen = new Map<string, string>();
  for (const { name } of v as { name: string }[]) {
    const log = name.replace(/[^A-Za-z0-9._-]+/g, '_').toLowerCase();
    const other = seen.get(log);
    if (other === undefined) seen.set(log, name);
    else if (other === name) issues.push(`${at(p)}: two checks are named "${name}"; give each check its own name, its log file is named after it`);
    else issues.push(`${at(p)}: the checks "${other}" and "${name}" would write one log file, which is named after the check; give them names that differ in more than case or punctuation`);
  }
  return issues;
};
/** The most entries a list of the safety policy holds. */
const SANDBOX_LIST = 100;

/** A branch name git takes as one (`main`, `release/2.x`): no leading `-`, which git would read as an option, and no `..`. */
const BRANCH_PATTERN = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const GROUP = T.obj({ type: T.oneOf(GROUP_TYPES), label: T.str(1, 80), 'jira?': T.re(JIRA_KEY, 'a Jira key looks like PROJ-123'), 'instructions?': T.str(1), 'defaultInstructions?': T.arr(entryId), 'baseBranch?': T.re(BRANCH_PATTERN, 'a branch name, e.g. feat/checkout-revamp'), 'oneBranch?': T.bool() });
const BRANCH = T.re(BRANCH_PATTERN, 'a branch name, e.g. main or release/2.x');

/** A `libraries:` entry. What a value of its `settings` may be, the plugin's manifest says (plugin.ts). */
const LIBRARY_ENTRY: Check = (v, p) => (kind(v) === 'object' ? T.obj({ path: T.str(1), 'enabled?': T.bool(), 'settings?': T.rec(settingPath, () => []) }) : T.str(1))(v, p);

const CONFIG_LAYER = T.obj({
  'agents?': T.rec(agentName, agentLayer),
  'pipeline?': T.arr(agentName),
  'scenarios?': scenariosLayer,
  'libraries?': T.arr(LIBRARY_ENTRY),
  'limits?': T.obj({ 'reviewRounds?': T.int(0, 20), 'gateAttempts?': T.int(1, 20), 'budgetUsd?': T.nonNegative(), 'parallelTasks?': T.int(1, 20) }),
  'language?': T.str(1),
  'baseBranch?': BRANCH,
  'intake?': INTAKE_LAYER,
  'repos?': T.rec(T.re(REPO_NAME, 'a repo name is letters, digits, ".", "_" and "-", e.g. api or web-app'), T.obj({ 'role?': T.str(1), 'path?': T.str(1), 'baseBranch?': BRANCH, 'gates?': GATES, 'forge?': T.oneOf(['github', 'gitlab']), 'services?': T.rec(SERVICE_NAME, SERVICE), 'worktree?': WORKTREE })),
  'jira?': T.obj({ 'allowedProjects?': T.arr(T.str(1)) }),
  // The sandbox's lists go to sandbox-runtime as its settings: a few entries each, never an unbounded list to validate.
  // `protectedBranches` and `allowNoVerify` are an older config's, read for nothing (`RetiredPolicy`): they still load.
  'policy?': T.obj({ 'protectedBranches?': T.arr(T.str(1), 0, SANDBOX_LIST), 'draftPrsOnly?': T.bool(), 'forbidAiAttribution?': T.bool(), 'allowNoVerify?': T.bool(), 'sandbox?': T.bool(), 'localPorts?': T.bool(), 'network?': T.arr(T.re(/^[A-Za-z0-9*.:[\]-]+$/, 'a host name, e.g. npm.acme.corp or *.acme.corp'), 0, SANDBOX_LIST), 'writable?': T.arr(T.re(/^(~[\\/]|\/|[A-Za-z]:[\\/])(?=.*[^\\/~.\s])/, 'a folder below ~ or the filesystem root, e.g. ~/.cache/go-build'), 0, SANDBOX_LIST), 'checkEnv?': T.arr(T.re(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a variable name, e.g. DATABASE_URL'), 0, SANDBOX_LIST), 'protectedChanges?': T.oneOf(PROTECTED_MODES), 'autoWiden?': T.bool() }),
  'git?': T.obj({ 'mode?': T.oneOf(['branch', 'worktree']) }),
  'editor?': T.str(1),
  'workDir?': T.re(/^(~$|~[\\/]|\/|[A-Za-z]:[\\/])/, 'a folder from ~ or the filesystem root, e.g. ~/claudestrator'),
  'context?': T.arr(T.str(1)),
  'groups?': T.rec(entryId, GROUP),
  'instructions?': T.rec(entryId, INSTRUCTION),
  'repoSets?': T.rec(T.re(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/, 'a name of up to 40 letters, digits, spaces, ".", "_" and "-"'), T.arr(T.re(REPO_NAME, 'a repo name'), 1)),
});

const validateConfigLayer = (v: unknown): string[] => CONFIG_LAYER(v ?? {}, '');
const validateAgentPatch = (v: unknown): string[] => T.obj(AGENT_LAYER)(v, '');

// Agents often write `null` for "not applicable"; treat it as absent instead of bouncing the report.
function dropNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropNulls);
  if (kind(v) !== 'object') return v;
  return Object.fromEntries(Object.entries(asRecord(v)).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)]));
}

const PLAN = T.obj(
  {
    type: T.oneOf(PLAN_TYPES),
    slug: T.re(SLUG_PATTERN, 'slug must be kebab-case latin'),
    'title?': T.str(1, 100),
    repos: T.arr(T.obj({ name: T.str(1), 'mode?': T.oneOf(['full', 'tests_only']), 'baseBranch?': BRANCH }), 1),
    'openQuestions?': T.arr(T.obj({ question: T.str(), default: T.str(), 'options?': T.arr(T.str(1)), 'followUp?': T.str(1), 'blocking?': T.bool() }, { strict: false })),
  },
  { strict: false }
);

/** The machine-readable part of a plan: `{ ok, value }` with defaults filled in, or `{ ok: false, issues }`. */
function parsePlanMeta(raw: unknown): ParseResult<PlanMeta> {
  const v = dropNulls(raw) as RawPlan;
  const issues = PLAN(v, '');
  if (issues.length) return { ok: false, issues };
  // Each repo once: the pipeline runs a step per repo, and a repo named twice would run its step again and again.
  const twice = [...new Set(v.repos.map((r) => r.name).filter((n, i, all) => all.indexOf(n) !== i))];
  if (twice.length) return { ok: false, issues: [`repos: ${twice.join(', ')} ${twice.length === 1 ? 'is' : 'are'} named more than once; name each repo once`] };
  return {
    ok: true,
    value: {
      type: v.type,
      slug: v.slug,
      ...(v.title && { title: v.title }),
      repos: v.repos.map((r) => ({ name: r.name, mode: r.mode || 'full', ...(r.baseBranch && { baseBranch: r.baseBranch }) })),
      openQuestions: (v.openQuestions || []).map((q) => {
        // The default is offered as the default: an option that repeats it is not offered twice.
        const options = (q.options || []).map((o) => o.trim()).filter((o, i, all) => o && o !== q.default.trim() && all.indexOf(o) === i);
        return { question: q.question, default: q.default, ...(options.length && { options }), ...(q.followUp && q.followUp.trim() && { followUp: q.followUp.trim() }), ...(q.blocking === true && { blocking: true }) };
      }),
    },
  };
}

/** Shapes below are what the checkers above have already validated; nothing else is promised about them. */
interface RawPlan {
  type: string;
  slug: string;
  title?: string;
  repos: { name: string; mode?: 'full' | 'tests_only'; baseBranch?: string }[];
  openQuestions?: { question: string; default: string; options?: string[]; followUp?: string; blocking?: boolean }[];
}
interface RawVerdict {
  status: 'approved' | 'changes_requested';
  summary: string;
  findings: Finding[];
}
interface RawReadiness {
  summary: string;
  criteria: { criterion: string; status: CriterionStatus; evidence?: unknown; files?: unknown[] }[];
  gaps?: { severity: ReportSeverity; problem: string; fix?: string }[];
  work?: { repo?: unknown; ref?: unknown }[];
  derivedCriteria?: unknown;
}
interface RawAudit {
  summary: string;
  scope?: unknown[];
  findings: AuditFinding[];
}

const FINDING = T.obj(
  { severity: T.oneOf(SEVERITIES), 'repo?': T.str(), 'file?': T.str(), 'line?': T.int(1), problem: T.str(1), 'fix?': T.str() },
  { strict: false }
);
// `status` may be left out: it follows from the findings (a subagent written for another tool may not give one).
const VERDICT = T.obj({ 'status?': T.oneOf(['approved', 'changes_requested']), summary: T.str(), findings: T.arr(FINDING) }, { strict: false });

function parseVerdict(raw: unknown): ParseResult<RawVerdict> {
  const v = dropNulls(raw) as RawVerdict;
  const issues = VERDICT(v, '');
  if (issues.length) return { ok: false, issues };
  const findings: Finding[] = v.findings.map((f) => ({
    severity: f.severity,
    ...(f.repo && { repo: f.repo }),
    ...(f.file && { file: f.file }),
    ...(f.line && { line: f.line }),
    problem: f.problem,
    ...(f.fix && { fix: f.fix }),
  }));
  const status = findings.some(isBlocking) ? 'changes_requested' : 'approved';
  if (v.status !== undefined && v.status !== status) {
    return { ok: false, issues: ['status: changes_requested exactly when there is at least one blocker or major finding'] };
  }
  return { ok: true, value: { status, summary: v.summary, findings } };
}

const WORK = T.obj({ status: T.oneOf(['done', 'blocked']), 'blockers?': T.arr(T.str()) }, { strict: false });
/** What goes with the status: each part that does not read is left out, and the status holds. */
const FOR_USER = T.arr(T.str());
const NEEDS = T.obj({ 'network?': T.arr(T.str()), 'writable?': T.arr(T.str()), 'localPorts?': T.bool() }, { strict: false });
const BUG = T.obj({ 'repo?': T.str(), 'file?': T.str(), problem: T.str(1) }, { strict: false });
const lines = (xs: string[] | undefined): string[] => (xs ?? []).map((x) => x.trim()).filter(Boolean);

/**
 * A code or tests stage's status. Lenient where the others are strict: a report without one (an older CLI, an agent
 * of your own that never says) is done, as before; `blocked` changes what happens next, `forUser` is only shown to you.
 */
function parseWork(raw: unknown): WorkReport {
  const none: WorkReport = { status: 'done', blockers: [], forUser: [], needs: { network: [], writable: [], localPorts: false }, bugs: [] };
  const v = asRecord(dropNulls(raw)) as { status?: string; blockers?: string[]; forUser?: string[]; needs?: Partial<Widening>; bugs?: TestBug[] };
  if (WORK(v, '').length) return none;
  const forUser = FOR_USER(v.forUser, '').length ? [] : lines(v.forUser);
  if (v.status !== 'blocked') return { ...none, forUser };
  const needs = NEEDS(v.needs, '').length ? none.needs : { network: lines(v.needs!.network), writable: lines(v.needs!.writable), localPorts: v.needs!.localPorts === true };
  const bugs = (Array.isArray(v.bugs) ? v.bugs : []).filter((b) => !BUG(b, '').length).map((b) => ({ ...(b.repo && { repo: b.repo }), ...(b.file && { file: b.file }), problem: b.problem }));
  return { status: 'blocked', blockers: lines(v.blockers), forUser, needs, bugs };
}

// ---------- report scenarios ----------

const asText = (v: unknown): string => (v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v));

const CRITERION = T.obj({ criterion: T.str(1), status: T.oneOf(CRITERION_STATUSES), 'evidence?': T.str(), 'files?': T.arr(T.str()) }, { strict: false });
const GAP = T.obj({ severity: T.oneOf(REPORT_SEVERITIES), problem: T.str(1), 'fix?': T.str() }, { strict: false });
const READINESS = T.obj(
  { summary: T.str(), criteria: T.arr(CRITERION, 1), 'gaps?': T.arr(GAP), 'work?': T.arr(T.obj({ 'repo?': T.str(), 'ref?': T.str() }, { strict: false })), 'derivedCriteria?': T.bool() },
  { strict: false }
);

/**
 * The verdict follows from the criteria, so a program decides it, not the agent: `not_ready` when a criterion is
 * partial or not met or a gap is critical or high, `needs_check` when what is left can only be verified by a human.
 */
function readinessVerdict(r: Pick<ReadinessValue, 'criteria' | 'gaps'>): ReadinessVerdict {
  const statuses = r.criteria.map((c) => c.status);
  if (statuses.some((x) => x === 'partial' || x === 'not_met') || r.gaps.some((g) => g.severity === 'critical' || g.severity === 'high')) return 'not_ready';
  if (statuses.includes('unverifiable')) return 'needs_check';
  return 'ready';
}

function parseReadiness(raw: unknown): ParseResult<Readiness> {
  const v = dropNulls(raw) as RawReadiness;
  const issues = READINESS(v, '');
  if (issues.length) return { ok: false, issues };
  const value: ReadinessValue = {
    summary: v.summary,
    criteria: v.criteria.map((c) => ({ criterion: c.criterion, status: c.status, evidence: asText(c.evidence), files: (c.files || []).map(String) })),
    gaps: (v.gaps || []).map((g) => ({ severity: g.severity, problem: g.problem, ...(g.fix && { fix: g.fix }) })),
    work: (v.work || []).filter((w) => w.repo || w.ref).map((w) => ({ repo: asText(w.repo), ref: asText(w.ref) })),
    derivedCriteria: v.derivedCriteria === true,
  };
  return { ok: true, value: { verdict: readinessVerdict(value), ...value } };
}

const AUDIT_FINDING = T.obj(
  { severity: T.oneOf(REPORT_SEVERITIES), title: T.str(1), 'category?': T.str(), 'repo?': T.str(), 'file?': T.str(), 'line?': T.int(1), problem: T.str(1), 'impact?': T.str(), 'fix?': T.str(), 'effort?': T.str() },
  { strict: false }
);
const AUDIT = T.obj({ summary: T.str(), 'scope?': T.arr(T.str()), findings: T.arr(AUDIT_FINDING) }, { strict: false });

function parseAudit(raw: unknown): ParseResult<Audit> {
  const v = dropNulls(raw) as RawAudit;
  const issues = AUDIT(v, '');
  if (issues.length) return { ok: false, issues };
  const rank = (f: { severity: ReportSeverity }): number => REPORT_SEVERITIES.indexOf(f.severity);
  const findings = v.findings
    .map((f) => ({
      severity: f.severity,
      title: f.title,
      ...(f.category && { category: f.category }),
      ...(f.repo && { repo: f.repo }),
      ...(f.file && { file: f.file }),
      ...(f.line && { line: f.line }),
      problem: f.problem,
      ...(f.impact && { impact: f.impact }),
      ...(f.fix && { fix: f.fix }),
      ...(f.effort && { effort: f.effort }),
    }))
    .sort((a, b) => rank(a) - rank(b));
  return { ok: true, value: { summary: v.summary, scope: (v.scope || []).map(String), findings } };
}

export type { Check };
export {
  PUBLISHING_ANSWERS,
  publishes,
  appliesChanges,
  needsYes,
  T,
  INTAKE,
  OUTPUTS,
  SCENARIOS,
  SCENARIO_OUTPUT,
  SCENARIO_ID,
  REPORT_SEVERITIES,
  CONDITION,
  CRITERION_STATUSES,
  SEVERITIES,
  SLUG_PATTERN,
  BRANCH_PATTERN,
  INSTRUCTION_MODES,
  AGENT_COLORS,
  RUNS,
  EFFORTS,
  AGENT_NAME,
  REPO_NAME,
  TASK_ID,
  PLAN_TYPES,
  GROUP_TYPES,
  JIRA_KEY,
  CHECKPOINT_OPTIONS,
  JIRA_ONLY_OPTIONS,
  INFO_EVENTS,
  validateSetting,
  validateLibraryLayer,
  PLUGIN_SETTING_TYPES,
  isInfoEvent,
  STATE_EVENTS,
  isBlocking,
  validateConfigLayer,
  validateAgentPatch,
  parsePlanMeta,
  parseVerdict,
  parseWork,
  parseReadiness,
  parseAudit,
  readinessVerdict,
};
