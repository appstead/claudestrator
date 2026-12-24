// What the project's config loosens (safety settings, limits, check commands) and your approval of it, kept in your own folder.
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { GITHUB_TOKENS } from './settings';
import { ServiceApprovals } from './services';
import type { Diagnostic, Policy } from './types';
import type { AgentLayer, ConfigLayer, Layer, LibraryEntry } from './config-types';
import type { SettingValues } from './plugin';
import { CONFIG_DIR, CONFIG_FILE, clone, projectConfigFile } from './config-util';
import { LIBRARY_PREFIX, entryEnabled, entryPath, entrySettings, libraryFile, loadLayers, mergeLayers, readProjectLayer } from './config-layers';

/**
 * One thing the project's config, or a library it lists, sets that the layers under it do not: a looser safety
 * setting, a higher spending limit, a check command that runs on this machine. A repo someone else wrote can carry
 * that file, so none of these applies before you approved it (`approveProjectConfig`).
 */
interface Loosening {
  layer: Layer;
  /** What it does, in words. */
  message: string;
  /** `safety`: also a warning of its own wherever the config's warnings show; `check`: a command a check runs. */
  kind: 'safety' | 'check';
  /** What an approval is for: this exact setting. A changed value is another one. */
  token: string;
  /** Where the project's config.yaml says it (`['policy', 'sandbox']`); a library's agents by the `libraries` that list it. */
  key: readonly string[];
  /** A library's: where its own data says it, as the path of a plugin's setting does (`scenarios.<id>.pr.push`). */
  setting?: string;
  /** Takes it out of a copy of its layer's config. */
  strip(config: ConfigLayer): void;
  /** The same setting of other agents, or the other checks of its repo, said with it in one line (`approvalLines`). */
  group?: LooseningGroup;
}

interface LooseningGroup {
  key: string;
  /** What this one adds to the line: an agent's name, a check's command. */
  name: string;
  /** The line for two or more. */
  say: (names: readonly string[]) => string;
}

interface SafetyArgs {
  token: string;
  field: keyof Policy;
  message: string;
  strip: (policy: Partial<Policy>) => void;
}

interface LimitArgs {
  token: string;
  message: string;
  field: 'budgetUsd' | 'reviewRounds' | 'gateAttempts';
}

interface AddArgs {
  name: string;
  token: string;
  field: keyof AgentLayer;
  message: string;
  /** The message for several agents that set the same: `the a, b and c agents`. */
  say: (agents: string) => string;
  strip: (agent: AgentLayer) => void;
}

/** `a`, `a and b`, `a, b and c`. */
const listed = (names: readonly string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * What the project config, and the libraries it lists, relax of the safety and the spending limits the layers under
 * them (yours, your libraries, the defaults) set, and the check commands they bring. A repo someone else wrote can
 * carry that file and those libraries, and the dashboard's Safety switches write it too: either way it is said wherever
 * the config's warnings show, and not applied until it was approved.
 */
function looseningsOf(layers: Layer[]): Loosening[] {
  const project = layers.find((l) => l.name === 'project');
  if (!project) return [];
  const brought = layers.filter((l) => l.listedBy === 'project');
  const under = mergeLayers(layers.filter((l) => l !== project && !brought.includes(l)));
  const was = { sandbox: true, localPorts: false, draftPrsOnly: true, forbidAiAttribution: false, protectedChanges: 'ask', autoWiden: false, ...under.policy };
  const p = project.config.policy ?? {};
  const out: Loosening[] = [];
  const safety = ({ token, field, message, strip }: SafetyArgs): void => {
    out.push({ layer: project, kind: 'safety', token, key: ['policy', field], message, strip: (c) => c.policy && strip(c.policy) });
  };
  const without = (mine: string[] | undefined, drop: readonly string[]): string[] => (mine ?? []).filter((x) => !drop.includes(x));
  if (p.sandbox === false && was.sandbox) safety({ token: 'policy.sandbox=false', field: 'sandbox', message: "turns the sandbox off: agents' commands, checks and git hooks run without it, and the guard alone does not stop a command that hides what it does (node -e, python -c, an npm script)", strip: (c) => delete c.sandbox });
  if (p.network && p.network.includes('*')) safety({ token: 'policy.network=*', field: 'network', message: 'lets sandboxed commands reach any host (network: "*")', strip: (c) => (c.network = without(c.network, ['*'])) });
  if (p.localPorts === true && !was.localPorts) safety({ token: 'policy.localPorts=true', field: 'localPorts', message: 'lets sandboxed commands open local ports and reach every service listening on this machine (localPorts)', strip: (c) => delete c.localPorts });
  if (p.autoWiden === true && !was.autoWiden) safety({ token: 'policy.autoWiden=true', field: 'autoWiden', message: 'opens hosts, build caches and local ports to a task without asking, when an agent says its change needs them (autoWiden)', strip: (c) => delete c.autoWiden });
  if (p.protectedChanges === 'rules' && was.protectedChanges !== 'rules') safety({ token: 'policy.protectedChanges=rules', field: 'protectedChanges', message: 'applies the rules agents write in .claude/rules/ without asking (protectedChanges: rules)', strip: (c) => delete c.protectedChanges });
  else if (p.protectedChanges === 'ask' && was.protectedChanges === 'off') safety({ token: 'policy.protectedChanges=ask', field: 'protectedChanges', message: "lets you apply the changes agents make to the repos' Claude Code and VS Code settings (protectedChanges: ask)", strip: (c) => delete c.protectedChanges });
  if (p.draftPrsOnly === false && was.draftPrsOnly) safety({ token: 'policy.draftPrsOnly=false', field: 'draftPrsOnly', message: 'opens PRs ready for review instead of as drafts', strip: (c) => delete c.draftPrsOnly });
  if (p.forbidAiAttribution === false && was.forbidAiAttribution) safety({ token: 'policy.forbidAiAttribution=false', field: 'forbidAiAttribution', message: 'allows AI attribution in commits and PRs', strip: (c) => delete c.forbidAiAttribution });
  const added = (mine: string[] | undefined, theirs: string[] | undefined): string[] => (mine ?? []).filter((x) => x !== '*' && !(theirs ?? []).includes(x));
  const network = added(p.network, under.policy.network);
  if (network.length) safety({ token: `policy.network+=${network.join(',')}`, field: 'network', message: `lets sandboxed commands and MCP reads reach ${network.join(', ')}`, strip: (c) => (c.network = without(c.network, network)) });
  const writable = added(p.writable, under.policy.writable);
  if (writable.length) safety({ token: `policy.writable+=${writable.join(',')}`, field: 'writable', message: `lets sandboxed commands, checks and git hooks write ${writable.join(', ')}`, strip: (c) => (c.writable = without(c.writable, writable)) });
  const checkEnv = added(p.checkEnv, under.policy.checkEnv);
  const github = checkEnv.filter((v) => GITHUB_TOKENS.includes(v));
  if (checkEnv.length) safety({ token: `policy.checkEnv+=${checkEnv.join(',')}`, field: 'checkEnv', message: `hands ${checkEnv.join(', ')} to checks and git hooks${github.length ? ` (${github.join(', ')}: a GitHub token, which can push and merge)` : ''}`, strip: (c) => (c.checkEnv = without(c.checkEnv, checkEnv)) });
  const projects = project.config.jira && project.config.jira.allowedProjects;
  const allowed = under.jira.allowedProjects ?? [];
  if (projects && allowed.length && (!projects.length || projects.some((k) => !allowed.includes(k)))) {
    out.push({ layer: project, kind: 'safety', token: `jira.allowedProjects=${projects.join(',')}`, key: ['jira', 'allowedProjects'], message: projects.length ? `allows Jira projects you did not (${projects.filter((k) => !allowed.includes(k)).join(', ')})` : 'allows every Jira project, where your config allows some', strip: (c) => c.jira && delete c.jira.allowedProjects });
  }
  // What a task may spend: a library holds no limits, so only the project's config can raise them.
  const limits = project.config.limits ?? {};
  const cap = under.limits.budgetUsd ?? 0;
  const limit = ({ token, message, field }: LimitArgs): void => {
    out.push({ layer: project, kind: 'safety', token, key: ['limits', field], message, strip: (c) => c.limits && delete c.limits[field] });
  };
  if (cap > 0 && limits.budgetUsd === 0) limit({ token: 'limits.budgetUsd=0', message: `removes the $${cap} budget cap of a task (limits.budgetUsd: 0): a task spends without a limit`, field: 'budgetUsd' });
  else if (cap > 0 && limits.budgetUsd !== undefined && limits.budgetUsd > cap) limit({ token: `limits.budgetUsd=${limits.budgetUsd}`, message: `raises the budget cap of a task from $${cap} to $${limits.budgetUsd} (limits.budgetUsd)`, field: 'budgetUsd' });
  const rounds = under.limits.reviewRounds ?? 2;
  if (limits.reviewRounds !== undefined && limits.reviewRounds > rounds) limit({ token: `limits.reviewRounds=${limits.reviewRounds}`, message: `raises the review rounds of a task from ${rounds} to ${limits.reviewRounds} (limits.reviewRounds)`, field: 'reviewRounds' });
  const attempts = under.limits.gateAttempts ?? 3;
  if (limits.gateAttempts !== undefined && limits.gateAttempts > attempts) limit({ token: `limits.gateAttempts=${limits.gateAttempts}`, message: `raises the attempts at red checks from ${attempts} to ${limits.gateAttempts} (limits.gateAttempts)`, field: 'gateAttempts' });
  // Agents, from the project's config and from the libraries it lists, which can only bring agents and scenarios.
  const agents: Loosening[] = [];
  for (const layer of [...brought, project]) {
    const add = ({ name, token, field, message, say, strip }: AddArgs): void => {
      const group = { key: `agents.${token}`, name, say: (names: readonly string[]) => say(`the ${listed(names)} agents`) };
      const key = layer === project ? ['agents', name, field] : ['libraries'];
      agents.push({ layer, kind: 'safety', token: `${layer.name}:agents.${name}.${token}`, key, setting: `agents.${name}.${field}`, message, strip: (c) => c.agents && c.agents[name] && strip(c.agents[name]!), group });
    };
    for (const [name, agent] of Object.entries(layer.config.agents ?? {})) {
      const was = under.agents.get(name);
      const before = (was && was.tools) ?? [];
      const reach = (agent.tools ?? []).filter((t) => (t === 'WebFetch' || t === 'WebSearch' || t.startsWith('WebFetch(') || t.startsWith('mcp__')) && !before.includes(t));
      if (reach.length) add({ name, token: `tools+=${reach.join(',')}`, field: 'tools', message: `gives the ${name} agent ${reach.join(', ')}, which reach${reach.length === 1 ? 'es' : ''} outside the sandbox`, say: (them) => `gives ${them} ${reach.join(', ')}, which reach${reach.length === 1 ? 'es' : ''} outside the sandbox`, strip: (a) => (a.tools = without(a.tools, reach)) });
      if (agent.mcp === true && was && was.mcp === false) add({ name, token: 'mcp=true', field: 'mcp', message: `turns MCP servers on for the ${name} agent, which reads through them outside the sandbox`, say: (them) => `turns MCP servers on for ${them}, which read through them outside the sandbox`, strip: (a) => delete a.mcp });
      const outside = 'on any host and any file you can write, which the guard alone does not hold back from a command that hides what it does (node -e, python -c)';
      if (agent.sandbox === false && !(was && was.sandbox === false)) add({ name, token: 'sandbox=false', field: 'sandbox', message: `runs the ${name} agent's commands outside the sandbox: ${outside}`, say: (them) => `runs the commands of ${them} outside the sandbox: ${outside}`, strip: (a) => delete a.sandbox });
      const folders = (agent.writable ?? []).map((w) => (/^~(?=$|[\\/])/.test(w) ? w : path.resolve(layer.baseDir, w))).filter((w) => !((was && was.writable) ?? []).includes(w));
      if (folders.length) add({ name, token: `writable+=${folders.join(',')}`, field: 'writable', message: `lets the ${name} agent write ${folders.join(', ')} besides its repos`, say: (them) => `lets ${them} write ${folders.join(', ')} besides their repos`, strip: (a) => (a.writable = (a.writable ?? []).filter((w) => !folders.includes(/^~(?=$|[\\/])/.test(w) ? w : path.resolve(layer.baseDir, w)))) });
      const servers = was && was.mcpServers && agent.mcpServers ? agent.mcpServers.filter((x) => !was.mcpServers!.includes(x)) : [];
      if (servers.length) add({ name, token: `mcpServers+=${servers.join(',')}`, field: 'mcpServers', message: `gives the ${name} agent the MCP server${servers.length === 1 ? '' : 's'} ${servers.join(', ')}, which it reads through outside the sandbox`, say: (them) => `gives ${them} the MCP server${servers.length === 1 ? '' : 's'} ${servers.join(', ')}, which they read through outside the sandbox`, strip: (a) => (a.mcpServers = without(a.mcpServers, servers)) });
    }
  }
  // A scenario that pushes a pull request's fixes, or posts its review, without asking: what leaves this machine under
  // your name is yours to say.
  const unasked = [
    { field: 'push', value: 'auto', says: "pushes the fixes of a pull request's review to it without asking" },
    { field: 'postWhen', value: 'auto', says: "posts a pull request's review to it without asking" },
  ] as const;
  for (const layer of [...brought, project]) {
    for (const [id, sc] of Object.entries(layer.config.scenarios ?? {})) {
      if (!sc || Array.isArray(sc) || !sc.pr) continue;
      for (const { field, value, says } of unasked) {
        if (sc.pr[field] !== value) continue;
        const strip = (c: ConfigLayer): void => {
          const mine = c.scenarios && c.scenarios[id];
          if (mine && !Array.isArray(mine) && mine.pr) delete mine.pr[field];
        };
        const key = layer === project ? ['scenarios', id, 'pr', field] : ['libraries'];
        const where = layer === project ? `its scenario "${id}"` : `the scenario "${id}" of the library`;
        agents.push({ layer, kind: 'safety', token: `${layer.name}:scenarios.${id}.pr.${field}=${value}`, key, setting: `scenarios.${id}.pr.${field}`, message: `${says} (${where}: pr.${field}: ${value})`, strip });
      }
    }
  }
  // The commands of the checks: each runs on this machine, and a commit can change what it runs.
  const checks: Loosening[] = [];
  for (const [repo, layer] of Object.entries(project.config.repos ?? {})) {
    const known = (under.repos.get(repo)?.gates ?? []).map((g) => JSON.stringify(g));
    for (const gate of layer.gates ?? []) {
      // One turned off runs nothing: it asks when it is turned on.
      if (gate.enabled === false || known.includes(JSON.stringify(gate))) continue;
      checks.push({
        layer: project,
        kind: 'check',
        token: `repos.${repo}.gates=${JSON.stringify(gate)}`,
        key: ['repos', repo, 'gates'],
        message: `runs the check "${gate.name}" of ${repo}: ${gate.cmd}`,
        group: { key: `repos.${repo}.gates`, name: gate.cmd, say: (cmds) => `runs ${cmds.length} checks of ${repo}: ${[...new Set(cmds)].join(', ')}` },
        strip: (c) => {
          const mine = c.repos && c.repos[repo];
          if (!mine) return;
          const rest = (mine.gates ?? []).filter((g) => JSON.stringify(g) !== JSON.stringify(gate));
          // Nothing of its own left: the layers under it hold the checks, not an empty list that would replace them.
          if (rest.length) mine.gates = rest;
          else delete mine.gates;
        },
      });
    }
  }
  // What a task's worktree of a repo gets: its setup commands run on this machine as the checks do, and its copy brings
  // files of your checkout the agents then read. A commit can change either.
  for (const [repo, layer] of Object.entries(project.config.repos ?? {})) {
    const was = under.repos.get(repo)?.worktree;
    for (const field of ['setup', 'copy'] as const) {
      const known = (was && was[field]) ?? [];
      for (const value of (layer.worktree && layer.worktree[field]) ?? []) {
        if (known.includes(value)) continue;
        const runs = field === 'setup';
        checks.push({
          layer: project,
          kind: 'check',
          token: `repos.${repo}.worktree.${field}=${JSON.stringify(value)}`,
          key: ['repos', repo, 'worktree', field],
          message: runs ? `runs in a task's worktree of ${repo}: ${value}` : `copies ${value} of your checkout of ${repo} into a task's worktree of it`,
          group: { key: `repos.${repo}.worktree.${field}`, name: value, say: (all) => (runs ? `runs in a task's worktree of ${repo}: ${[...new Set(all)].join(', ')}` : `copies ${[...new Set(all)].join(', ')} of your checkout of ${repo} into a task's worktree of it`) },
          strip: (c) => {
            const mine = c.repos && c.repos[repo] && c.repos[repo]!.worktree;
            if (!mine) return;
            const rest = (mine[field] ?? []).filter((v) => v !== value);
            if (rest.length) mine[field] = rest;
            else delete mine[field];
          },
        });
      }
    }
  }
  return [...out, ...agents, ...checks];
}

/**
 * What waits for your approval, in lines to read at once: one for the same setting of several agents, one for the
 * checks of a repo (each command said once), the rest as they are.
 */
function approvalLines(pending: readonly Loosening[]): string[] {
  const groups = new Map<string, Loosening[]>();
  const lines: (Loosening | Loosening[])[] = [];
  for (const f of pending) {
    if (!f.group) {
      lines.push(f);
      continue;
    }
    const seen = groups.get(f.group.key);
    if (seen) seen.push(f);
    else {
      const fresh = [f];
      groups.set(f.group.key, fresh);
      lines.push(fresh);
    }
  }
  return lines.map((l) => (!Array.isArray(l) ? l.message : l.length === 1 ? l[0]!.message : l[0]!.group!.say(l.map((f) => f.group!.name))));
}

/** The `policy_loosened` warnings of the settings that loosen safety; what a check runs is said where it is approved. */
function loosened(layers: Layer[], found: Loosening[] = looseningsOf(layers)): Diagnostic[] {
  const project = layers.find((l) => l.name === 'project');
  return found
    .filter((f) => f.kind === 'safety')
    .map((f) => ({ level: 'warning', code: 'policy_loosened', source: f.layer.file, message: `${f.layer === project ? `the project's config (${CONFIG_DIR}/${CONFIG_FILE})` : `the library "${f.layer.name.slice(LIBRARY_PREFIX.length)}" the project's config lists`} ${f.message}` }));
}

/** Where your approvals of project configs are: in your own Claudestrator folder, never in the project, which a commit can change. */
const approvalsFile = (home: string = os.homedir()): string => path.join(home, CONFIG_DIR, 'config-approved.json');
const hashOf = (f: Loosening): string => crypto.createHash('sha256').update(f.token).digest('hex');

const approvalsOf = (workspace: string, home: string | undefined): ServiceApprovals => new ServiceApprovals(approvalsFile(home), path.resolve(workspace));

/** The layers without what the project's config loosens and you have not approved, and what that left out. */
async function withoutUnapproved(layers: Layer[], { workspace, home }: { workspace: string; home?: string | undefined }): Promise<{ layers: Layer[]; pending: Loosening[]; found: Loosening[] }> {
  const found = looseningsOf(layers);
  if (!found.length) return { layers, pending: [], found };
  const approvals = approvalsOf(workspace, home);
  const pending: Loosening[] = [];
  for (const f of found) if (!(await approvals.has(hashOf(f)))) pending.push(f);
  if (!pending.length) return { layers, pending, found };
  const stripped = layers.map((layer) => {
    const mine = pending.filter((f) => f.layer === layer);
    if (!mine.length) return layer;
    const config = clone(layer.config);
    for (const f of mine) f.strip(config);
    return { ...layer, config };
  });
  return { layers: stripped, pending, found };
}

/**
 * The layers with the project's config as its file says it, also when it does not validate: a config with an error
 * loosens what it says all the same once the error is fixed, so that is told, and kept apart from what an edit adds.
 * Throws when the file reads as no config at all (it does not parse, or is not a mapping).
 */
async function layersAsWritten({ workspace, home }: { workspace: string; home?: string | undefined }): Promise<{ layers: Layer[]; raw: unknown }> {
  const [{ layers }, read] = await Promise.all([loadLayers({ workspace, ...(home && { home }) }), readProjectLayer(workspace)]);
  if (read.layer) return { layers, raw: read.raw };
  if (read.raw === null || typeof read.raw !== 'object' || Array.isArray(read.raw)) throw new Error(`${CONFIG_DIR}/${CONFIG_FILE} reads as no config: ${read.issues.join('; ')}`);
  const file = projectConfigFile(workspace);
  // Not validated: read only for what it loosens, never applied. Its own libraries do not load until it validates.
  const project: Layer = { name: 'project', baseDir: path.dirname(file), config: read.raw as ConfigLayer, file };
  return { layers: [...layers.filter((l) => l.name !== 'project'), project], raw: read.raw };
}

/** What waits for your approval: of the config as written, or, where that cannot be told, of the layers that load. */
async function pendingOf(where: { workspace: string; home?: string | undefined }): Promise<Loosening[]> {
  try {
    return (await withoutUnapproved((await layersAsWritten(where)).layers, where)).pending;
  } catch {
    const { layers } = await loadLayers({ workspace: where.workspace, ...(where.home && { home: where.home }) });
    return (await withoutUnapproved(layers, where)).pending;
  }
}

/**
 * What the project's config (and the libraries it lists) loosens or brings that is not approved yet, in lines
 * (`approvalLines`) for the window to put to you, also while the config has errors. Empty when there is nothing to approve.
 */
async function pendingProjectApproval(where: { workspace: string; home?: string | undefined }): Promise<string[]> {
  return approvalLines(await pendingOf(where));
}

/**
 * Approves what the project's config loosens or brings, as it is now: your yes to what `pendingProjectApproval` showed.
 * Only for what you chose to do with the project's config; the approval stays in your own folder.
 */
async function approveProjectConfig(where: { workspace: string; home?: string | undefined }): Promise<number> {
  const pending = await pendingOf(where);
  const approvals = approvalsOf(where.workspace, where.home);
  for (const f of pending) await approvals.add(hashOf(f));
  return pending.length;
}

/** What the project's config.yaml loosens as its file says it, by token, with what it parsed to. */
interface WrittenLoosenings {
  raw: unknown;
  found: Map<string, Loosening>;
}

/** What the project's config loosens or brings as written; null when that cannot be told, which is never "nothing". */
async function writtenLoosenings(where: { workspace: string; home?: string | undefined }): Promise<WrittenLoosenings | null> {
  try {
    const { layers, raw } = await layersAsWritten(where);
    return { raw, found: new Map(looseningsOf(layers).map((f) => [f.token, f])) };
  } catch {
    return null;
  }
}

/** The value at a key of what YAML parsed, own properties only. */
function valueAt(raw: unknown, key: readonly string[]): unknown {
  let v = raw;
  for (const k of key) {
    if (v === null || typeof v !== 'object' || !Object.hasOwn(v, k)) return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}

/** The library files a config as written lists and loads (one turned off is not loaded), each with your values of its settings. */
function librariesOf({ raw, workspace, home }: { raw: unknown; workspace: string; home: string | undefined }): Map<string, SettingValues> {
  const entries = valueAt(raw, ['libraries']);
  const baseDir = path.dirname(projectConfigFile(workspace));
  if (!Array.isArray(entries)) return new Map();
  const loaded = entries.filter((e): e is LibraryEntry => typeof e === 'string' || (e !== null && typeof e === 'object' && typeof (e as { path?: unknown }).path === 'string')).filter(entryEnabled);
  return new Map(loaded.map((e) => [libraryFile({ entry: entryPath(e), baseDir, home }), entrySettings(e)]));
}

/** Whether `now` sets a plugin's setting at `at`, or inside it (`agents.<id>.tools.0`), to what `was` did not. */
const setsAnew = ({ was, now, at }: { was: SettingValues; now: SettingValues; at: string }): boolean =>
  Object.entries(now).some(([k, v]) => (k === at || k.startsWith(`${at}.`)) && !isDeepStrictEqual(v, was[k]));

interface ApproveEditArgs {
  workspace: string;
  /** `writtenLoosenings` before the edit. */
  before: WrittenLoosenings | null;
  home: string | undefined;
}

/**
 * An edit you made of the project's config (the dashboard's switches and pages) is approved for what it wrote: a
 * setting that loosens, new, at a key the edit changed, a library the edit listed, or a plugin's setting it set. What
 * the file already said, and what it says at a key the edit left alone, waits for your approval as it did; so does all
 * of it when what the file said before cannot be told.
 */
async function approveEdit({ workspace, before, home }: ApproveEditArgs): Promise<void> {
  if (!before) return;
  const after = await writtenLoosenings({ workspace, home });
  if (!after) return;
  const listed = librariesOf({ raw: before.raw, workspace, home });
  const lists = librariesOf({ raw: after.raw, workspace, home });
  const wroteLibrary = ({ layer: { file }, setting }: Loosening): boolean => {
    if (file === undefined) return false;
    const was = listed.get(file);
    return !was || (setting !== undefined && setsAnew({ was, now: lists.get(file) ?? {}, at: setting }));
  };
  const approvals = approvalsOf(workspace, home);
  for (const [token, f] of after.found) {
    if (before.found.has(token)) continue;
    const wrote = f.layer.name === 'project' ? !isDeepStrictEqual(valueAt(before.raw, f.key), valueAt(after.raw, f.key)) : wroteLibrary(f);
    if (wrote) await approvals.add(hashOf(f));
  }
}

export type { WrittenLoosenings };
export { approvalLines, loosened, approvalsFile, withoutUnapproved, pendingProjectApproval, approveProjectConfig, writtenLoosenings, approveEdit };
