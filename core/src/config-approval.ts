// What the project's config loosens (safety settings, limits, check commands) and your approval of it, kept in your own folder.
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { GITHUB_TOKENS } from './settings';
import { ServiceApprovals } from './services';
import type { Diagnostic, Policy } from './types';
import type { AgentLayer, ConfigLayer, Layer } from './config-types';
import { CONFIG_DIR, CONFIG_FILE, clone } from './config-util';
import { LIBRARY_PREFIX, loadLayers, mergeLayers } from './config-layers';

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
  /** Takes it out of a copy of its layer's config. */
  strip(config: ConfigLayer): void;
}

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
  const was = { sandbox: true, localPorts: false, allowNoVerify: false, draftPrsOnly: true, forbidAiAttribution: false, protectedBranches: ['main', 'master'], protectedChanges: 'ask', ...under.policy };
  const p = project.config.policy ?? {};
  const out: Loosening[] = [];
  const safety = (token: string, message: string, strip: (policy: Partial<Policy>) => void): void => {
    out.push({ layer: project, kind: 'safety', token, message, strip: (c) => c.policy && strip(c.policy) });
  };
  const without = (mine: string[] | undefined, drop: readonly string[]): string[] => (mine ?? []).filter((x) => !drop.includes(x));
  if (p.sandbox === false && was.sandbox) safety('policy.sandbox=false', "turns the sandbox off: agents' commands, checks and git hooks run without it, and the guard alone does not stop a command that hides what it does (node -e, python -c, an npm script)", (c) => delete c.sandbox);
  if (p.network && p.network.includes('*')) safety('policy.network=*', 'lets sandboxed commands reach any host (network: "*")', (c) => (c.network = without(c.network, ['*'])));
  if (p.localPorts === true && !was.localPorts) safety('policy.localPorts=true', 'lets sandboxed commands open local ports and reach every service listening on this machine (localPorts)', (c) => delete c.localPorts);
  if (p.allowNoVerify === true && !was.allowNoVerify) safety('policy.allowNoVerify=true', 'lets git hooks be skipped (allowNoVerify)', (c) => delete c.allowNoVerify);
  if (p.protectedChanges === 'rules' && was.protectedChanges !== 'rules') safety('policy.protectedChanges=rules', 'applies the rules agents write in .claude/rules/ without asking (protectedChanges: rules)', (c) => delete c.protectedChanges);
  else if (p.protectedChanges === 'ask' && was.protectedChanges === 'off') safety('policy.protectedChanges=ask', "lets you apply the changes agents make to the repos' Claude Code and VS Code settings (protectedChanges: ask)", (c) => delete c.protectedChanges);
  if (p.draftPrsOnly === false && was.draftPrsOnly) safety('policy.draftPrsOnly=false', 'opens PRs ready for review instead of as drafts', (c) => delete c.draftPrsOnly);
  if (p.forbidAiAttribution === false && was.forbidAiAttribution) safety('policy.forbidAiAttribution=false', 'allows AI attribution in commits and PRs', (c) => delete c.forbidAiAttribution);
  const unprotected = p.protectedBranches ? was.protectedBranches.filter((b) => !p.protectedBranches!.includes(b)) : [];
  if (unprotected.length) safety(`policy.protectedBranches-=${unprotected.join(',')}`, `no longer protects ${unprotected.join(', ')}`, (c) => (c.protectedBranches = [...new Set([...(c.protectedBranches ?? []), ...unprotected])]));
  const added = (mine: string[] | undefined, theirs: string[] | undefined): string[] => (mine ?? []).filter((x) => x !== '*' && !(theirs ?? []).includes(x));
  const network = added(p.network, under.policy.network);
  if (network.length) safety(`policy.network+=${network.join(',')}`, `lets sandboxed commands and MCP reads reach ${network.join(', ')}`, (c) => (c.network = without(c.network, network)));
  const writable = added(p.writable, under.policy.writable);
  if (writable.length) safety(`policy.writable+=${writable.join(',')}`, `lets sandboxed commands, checks and git hooks write ${writable.join(', ')}`, (c) => (c.writable = without(c.writable, writable)));
  const checkEnv = added(p.checkEnv, under.policy.checkEnv);
  const github = checkEnv.filter((v) => GITHUB_TOKENS.includes(v));
  if (checkEnv.length) safety(`policy.checkEnv+=${checkEnv.join(',')}`, `hands ${checkEnv.join(', ')} to checks and git hooks${github.length ? ` (${github.join(', ')}: a GitHub token, which can push and merge)` : ''}`, (c) => (c.checkEnv = without(c.checkEnv, checkEnv)));
  const projects = project.config.jira && project.config.jira.allowedProjects;
  const allowed = under.jira.allowedProjects ?? [];
  if (projects && allowed.length && (!projects.length || projects.some((k) => !allowed.includes(k)))) {
    out.push({ layer: project, kind: 'safety', token: `jira.allowedProjects=${projects.join(',')}`, message: projects.length ? `allows Jira projects you did not (${projects.filter((k) => !allowed.includes(k)).join(', ')})` : 'allows every Jira project, where your config allows some', strip: (c) => c.jira && delete c.jira.allowedProjects });
  }
  // What a task may spend: a library holds no limits, so only the project's config can raise them.
  const limits = project.config.limits ?? {};
  const cap = under.limits.budgetUsd ?? 0;
  const limit = (token: string, message: string, field: 'budgetUsd' | 'reviewRounds' | 'gateAttempts'): void => {
    out.push({ layer: project, kind: 'safety', token, message, strip: (c) => c.limits && delete c.limits[field] });
  };
  if (cap > 0 && limits.budgetUsd === 0) limit('limits.budgetUsd=0', `removes the $${cap} budget cap of a task (limits.budgetUsd: 0): a task spends without a limit`, 'budgetUsd');
  else if (cap > 0 && limits.budgetUsd !== undefined && limits.budgetUsd > cap) limit(`limits.budgetUsd=${limits.budgetUsd}`, `raises the budget cap of a task from $${cap} to $${limits.budgetUsd} (limits.budgetUsd)`, 'budgetUsd');
  const rounds = under.limits.reviewRounds ?? 2;
  if (limits.reviewRounds !== undefined && limits.reviewRounds > rounds) limit(`limits.reviewRounds=${limits.reviewRounds}`, `raises the review rounds of a task from ${rounds} to ${limits.reviewRounds} (limits.reviewRounds)`, 'reviewRounds');
  const attempts = under.limits.gateAttempts ?? 3;
  if (limits.gateAttempts !== undefined && limits.gateAttempts > attempts) limit(`limits.gateAttempts=${limits.gateAttempts}`, `raises the attempts at red checks from ${attempts} to ${limits.gateAttempts} (limits.gateAttempts)`, 'gateAttempts');
  // Agents, from the project's config and from the libraries it lists, which can only bring agents and scenarios.
  const agents: Loosening[] = [];
  for (const layer of [...brought, project]) {
    const add = (name: string, token: string, message: string, strip: (agent: AgentLayer) => void): void => {
      agents.push({ layer, kind: 'safety', token: `${layer.name}:agents.${name}.${token}`, message, strip: (c) => c.agents && c.agents[name] && strip(c.agents[name]!) });
    };
    for (const [name, agent] of Object.entries(layer.config.agents ?? {})) {
      const was = under.agents.get(name);
      const before = (was && was.tools) ?? [];
      const reach = (agent.tools ?? []).filter((t) => (t === 'WebFetch' || t === 'WebSearch' || t.startsWith('WebFetch(') || t.startsWith('mcp__')) && !before.includes(t));
      if (reach.length) add(name, `tools+=${reach.join(',')}`, `gives the ${name} agent ${reach.join(', ')}, which reach${reach.length === 1 ? 'es' : ''} outside the sandbox`, (a) => (a.tools = without(a.tools, reach)));
      if (agent.mcp === true && was && was.mcp === false) add(name, 'mcp=true', `turns MCP servers on for the ${name} agent, which reads through them outside the sandbox`, (a) => delete a.mcp);
      if (agent.sandbox === false && !(was && was.sandbox === false)) add(name, 'sandbox=false', `runs the ${name} agent's commands outside the sandbox: on any host and any file you can write, which the guard alone does not hold back from a command that hides what it does (node -e, python -c)`, (a) => delete a.sandbox);
      const folders = (agent.writable ?? []).map((w) => (/^~(?=$|[\\/])/.test(w) ? w : path.resolve(layer.baseDir, w))).filter((w) => !((was && was.writable) ?? []).includes(w));
      if (folders.length) add(name, `writable+=${folders.join(',')}`, `lets the ${name} agent write ${folders.join(', ')} besides its repos`, (a) => (a.writable = (a.writable ?? []).filter((w) => !folders.includes(/^~(?=$|[\\/])/.test(w) ? w : path.resolve(layer.baseDir, w)))));
      const servers = was && was.mcpServers && agent.mcpServers ? agent.mcpServers.filter((x) => !was.mcpServers!.includes(x)) : [];
      if (servers.length) add(name, `mcpServers+=${servers.join(',')}`, `gives the ${name} agent the MCP server${servers.length === 1 ? '' : 's'} ${servers.join(', ')}, which it reads through outside the sandbox`, (a) => (a.mcpServers = without(a.mcpServers, servers)));
    }
  }
  // The commands of the checks: each runs on this machine, and a commit can change what it runs.
  const checks: Loosening[] = [];
  for (const [repo, layer] of Object.entries(project.config.repos ?? {})) {
    const known = (under.repos.get(repo)?.gates ?? []).map((g) => JSON.stringify(g));
    for (const gate of layer.gates ?? []) {
      if (known.includes(JSON.stringify(gate))) continue;
      checks.push({
        layer: project,
        kind: 'check',
        token: `repos.${repo}.gates=${JSON.stringify(gate)}`,
        message: `runs the check "${gate.name}" of ${repo}: ${gate.cmd}`,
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
  return [...out, ...agents, ...checks];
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
 * What the project's config (and the libraries it lists) loosens or brings that is not approved yet, in words, for the
 * dashboard to put to you. Empty when there is nothing to approve.
 */
async function pendingProjectApproval({ workspace, home }: { workspace: string; home?: string | undefined }): Promise<string[]> {
  const { layers } = await loadLayers({ workspace, ...(home && { home }) });
  return (await withoutUnapproved(layers, { workspace, home })).pending.map((f) => f.message);
}

/**
 * Approves what the project's config loosens or brings, as it is now: your yes to what `pendingProjectApproval` showed.
 * Only for what you chose to do with the project's config; the approval stays in your own folder.
 */
async function approveProjectConfig({ workspace, home }: { workspace: string; home?: string | undefined }): Promise<number> {
  const { layers } = await loadLayers({ workspace, ...(home && { home }) });
  const { pending } = await withoutUnapproved(layers, { workspace, home });
  const approvals = approvalsOf(workspace, home);
  for (const f of pending) await approvals.add(hashOf(f));
  return pending.length;
}

/** The settings of the project's config that loosen or bring something, by their tokens; none when it cannot be read. */
async function looseningTokens({ workspace, home }: { workspace: string; home?: string | undefined }): Promise<Map<string, Loosening>> {
  try {
    const { layers } = await loadLayers({ workspace, ...(home && { home }) });
    return new Map(looseningsOf(layers).map((f) => [f.token, f]));
  } catch {
    return new Map();
  }
}

/**
 * An edit you made of the project's config (the dashboard's switches and pages) is approved for what it added: what the
 * file already said, and has not been approved, stays as it was.
 */
async function approveEdit(workspace: string, before: Map<string, Loosening>, home: string | undefined): Promise<void> {
  const approvals = approvalsOf(workspace, home);
  for (const [token, f] of await looseningTokens({ workspace, home })) if (!before.has(token)) await approvals.add(hashOf(f));
}

export { loosened, approvalsFile, withoutUnapproved, pendingProjectApproval, approveProjectConfig, looseningTokens, approveEdit };
