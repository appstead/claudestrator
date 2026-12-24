// What the config pages ask: agents, scenarios, groups and instructions, backups and snapshots, libraries, and any
// value of the config.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { exists } from '../../../core/src/files';
import * as cfg from '../../../core/src/config';
import * as backups from '../../../core/src/backup';
import * as libraries from '../../../core/src/library';
import * as install from '../../../core/src/plugin-install';
import { buildPipeline, outline, scenarioPipeline, takesPr } from '../../../core/src/pipeline';
import { snapshotTime } from '../../../core/src/snapshots';
import { effectiveFor } from '../../../core/src/defaults';
import { AGENT_COLORS, OUTPUTS, EFFORTS } from '../../../core/src/protocol';
import type { ConfigData, NewAgentParams, Rpc, RpcHandlers, SaveGroupParams, SaveInstructionParams, SaveScenarioParams } from '../../../core/src/wire';
import type { ConfigLayer } from '../../../core/src/config';
import { type RpcContext, LANGUAGES } from './context';
import { askScope } from './plugin-install';

interface DeleteEntryArgs {
  section: cfg.EntrySection;
  id: string;
  detail: string;
}

function configRpc(ctx: RpcContext) {

  const deleteEntry = async ({ section, id, detail }: DeleteEntryArgs): Promise<boolean> => {
    const r = await ctx.orch.config();
    const label = (r.ok && r.config[section][id] && r.config[section][id]!.label) || id;
    const ok = await vscode.window.showWarningMessage(`Delete the ${section === 'groups' ? 'group' : 'instruction'} "${label}"?`, { modal: true, detail: `It is removed from config.yaml. ${detail}` }, 'Delete');
    if (!ok) return false;
    await cfg.removeEntry({ workspace: ctx.root, section, id });
    return true;
  };

  return {

    // ---------- agents & pipeline ----------

    async $config(): Promise<ConfigData> {
      const r = await ctx.orch.config();
      // Only a layer that validates: one with errors (a repo of null) is said through r.errors, not read as a layer.
    const project = ctx.root ? (await cfg.readProjectLayer(ctx.root)).layer : null;
    const layer: ConfigLayer = project ? cfg.layerWithoutServiceEnv(project) : {};
      const base = { root: ctx.root, hasConfig: await ctx.orch.hasProjectConfig(), files: { project: ctx.root && cfg.projectConfigFile(ctx.root), user: cfg.userConfigFile() }, layer, colors: AGENT_COLORS, outputs: OUTPUTS, efforts: EFFORTS, builtins: cfg.builtinAgentNames(), languages: LANGUAGES, libraries: ctx.root ? await libraries.listLibraries({ workspace: ctx.root }) : [] };
      if (!r.ok) return { ...base, ok: false, errors: r.errors.map((e) => e.message), warnings: (r.warnings || []).map((w) => w.message) };
      const pipeline = buildPipeline(r.config);
      const agents = Object.values(r.config.agents).map((a) => ({
        ...a,
        instructions: undefined,
        instructionsPreview: a.instructions.slice(0, 600),
        instructionsLength: a.instructions.length,
        overridden: Boolean(layer.agents && layer.agents[a.name]),
        actual: effectiveFor({ agent: a, defaults: ctx.orch.health.defaults }),
        builtin: cfg.builtinAgentNames().includes(a.name),
      }));
      const defaults = ctx.orch.health.defaults ? { models: ctx.orch.health.defaults.models, byModel: ctx.orch.health.defaults.byModel } : null;
      const prScenarios = Object.keys(r.config.custom).filter((scenario) => takesPr(buildPipeline(r.config, { scenario })));
      return { ...base, ok: true, prScenarios, warnings: [...r.warnings, ...pipeline.warnings].map((w) => w.message), config: { ...cfg.withoutServiceEnv(r.config), agents: undefined }, agents, pipeline, outline: outline(pipeline), defaults };
    },

    async $updateAgent({ name, patch }: { name: string; patch: Record<string, unknown> }) {
      const r = await ctx.orch.config();
      const gains = await cfg.agentGains({ workspace: ctx.root, agent: name, patch, now: r.ok ? r.config.agents[name] : undefined });
      if (gains.length) await ctx.confirmRun({ message: `Let the ${name} agent do more?`, detail: `${gains.join('\n')}\n\nThis decides what the agent may do on your machine.` });
      await cfg.updateAgentConfig({ workspace: ctx.root, agent: name, patch });
    },

    async $resetAgent({ name }: { name: string }) {
      const ok = await vscode.window.showWarningMessage(`Reset "${name}" to its default definition?`, { modal: true, detail: 'Removes what this workspace\'s config.yaml says about the agent (model, tools, instructions…). Its instructions file, if any, stays on disk.' }, 'Reset');
      if (ok) await cfg.resetAgentConfig(ctx.root, name);
    },

    async $setPipeline({ pipeline }: { pipeline: string[] }) {
      await cfg.setPipeline(ctx.root, pipeline);
    },

    async $setScenario({ scenario, agents }: { scenario: string; agents: string[] }) {
      await cfg.setScenario({ workspace: ctx.root, scenario, agents });
    },

    /**
     * Creates or changes a custom scenario. `agents`: `[{ name, model?, effort? }]`; without `id` a new one is named after
     * its label. Returns its id.
     */
    async $saveScenario({ id, label, description, agents = [], intake }: SaveScenarioParams) {
      return { id: await cfg.saveCustomScenario({ workspace: ctx.root, id, label, description, agents, intake }) };
    },

    async $deleteScenario({ id }: { id: string }) {
      const r = await ctx.orch.config();
      const label = (r.ok && r.config.custom[id] && r.config.custom[id]!.label) || ({ readiness: 'Check readiness', audit: 'Audit' } as Record<string, string>)[id] || id;
      const builtin = cfg.builtinScenarioIds().includes(id);
      const ok = await vscode.window.showWarningMessage(`Delete the scenario "${label}"?`, { modal: true, detail: builtin ? 'It disappears from the menu. You can bring it back from the same menu.' : 'Its agents stay; only this scenario (their order, models and effort) is removed from config.yaml. Tasks already started keep running.' }, 'Delete');
      if (!ok) return { deleted: false };
      await cfg.removeScenario(ctx.root, id);
      return { deleted: true };
    },

    async $restoreScenario({ id }: { id: string }) {
      await cfg.restoreScenario(ctx.root, id);
    },

    // ---------- task groups and instructions ----------

    async $saveGroup({ id, type, label, jira, instructions, defaultInstructions, baseBranch, oneBranch }: SaveGroupParams) {
      return { id: await cfg.saveGroup({ workspace: ctx.root, id, type, label, jira, instructions, defaultInstructions, baseBranch, oneBranch }) };
    },

    async $deleteGroup({ id }: { id: string }) {
      return { deleted: await deleteEntry({ section: 'groups', id, detail: 'Tasks already in it keep showing it.' }) };
    },

    async $saveInstruction({ id, label, text }: SaveInstructionParams) {
      return { id: await cfg.saveInstruction({ workspace: ctx.root, id, label, text }) };
    },

    async $deleteInstruction({ id }: { id: string }) {
      return { deleted: await deleteEntry({ section: 'instructions', id, detail: 'Tasks that picked it keep following it.' }) };
    },

    /** Saves the project's agents, pipeline and scenarios (with the agents' instruction files) to a file you pick. */
    async $backupConfig() {
      const now = new Date();
      const backup = await backups.createBackup({ workspace: ctx.root, now });
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(ctx.root, `claudestrator-backup-${now.toISOString().slice(0, 10)}.yaml`)),
        filters: { 'Claudestrator backup': ['yaml', 'yml'] },
        saveLabel: 'Save backup',
        title: 'Save backup of agents, pipeline and scenarios',
      });
      if (!uri) return { saved: false };
      await fs.promises.writeFile(uri.fsPath, backup.text);
      return { saved: true, file: uri.fsPath, agents: backup.agents, scenarios: backup.scenarios, pipeline: backup.pipeline };
    },

    /** Reads a backup you pick and, after you confirm, writes its agents, pipeline and scenarios into the project. */
    async $restoreConfigBackup() {
      const nothing = { cancelled: true, agents: [], pipeline: false, scenarios: [], skipped: [] };
      const [uri] = (await vscode.window.showOpenDialog({ canSelectMany: false, defaultUri: vscode.Uri.file(ctx.root), openLabel: 'Restore', title: 'Restore from backup', filters: { 'Claudestrator backup': ['yaml', 'yml', 'json'] } })) || [];
      if (!uri) return nothing;
      const parsed = backups.parseBackup(await fs.promises.readFile(uri.fsPath, 'utf8'));
      if (!parsed.ok) throw new Error(parsed.error);
      const plan = await backups.previewRestore({ workspace: ctx.root, backup: parsed.backup });
      const count = plan.agents.add.length + plan.agents.replace.length + plan.scenarios.add.length + plan.scenarios.replace.length + (plan.pipeline ? 1 : 0);
      const left = plan.skipped.map((x) => `${x.kind === 'pipeline' ? 'the pipeline' : `${x.kind} ${x.id}`} (${x.reason})`).join('; ');
      if (!count) throw new Error(`Nothing can be restored from this backup: ${left}`);
      const line = (label: string, ids: string[]): string | false => ids.length > 0 && `${label}: ${ids.join(', ')}.`;
      const detail = [
        line('Agents added', plan.agents.add),
        line('Agents replaced, with their instructions', plan.agents.replace),
        plan.pipeline && "The pipeline is replaced with the backup's.",
        line('Scenarios added', plan.scenarios.add),
        line('Scenarios replaced', plan.scenarios.replace),
        left && `Left out: ${left}.`,
        'Everything else in this project stays as it is.',
      ].filter(Boolean).join('\n\n');
      const ok = await vscode.window.showWarningMessage(`Restore ${count} item${count === 1 ? '' : 's'} from the backup?`, { modal: true, detail }, 'Restore');
      if (!ok) return nothing;
      const done = await backups.restoreBackup({ workspace: ctx.root, backup: parsed.backup });
      return { cancelled: false, agents: [...done.agents.add, ...done.agents.replace], pipeline: done.pipeline, scenarios: [...done.scenarios.add, ...done.scenarios.replace], skipped: done.skipped };
    },

    async $configSnapshots() {
      return cfg.configSnapshots({ workspace: ctx.root });
    },

    async $configSnapshotDiff({ scope, name }: { scope: 'project' | 'user'; name: string }) {
      return cfg.configSnapshotDiff({ workspace: ctx.root, scope, name });
    },

    /** Puts an earlier version of a config.yaml back, after you confirm. */
    async $restoreConfigSnapshot({ scope, name }: { scope: 'project' | 'user'; name: string }) {
      const at = snapshotTime(name);
      const when = at ? new Date(at).toLocaleString() : name;
      const which = scope === 'project' ? "this project's config.yaml" : 'your own config.yaml';
      const ok = await vscode.window.showWarningMessage(`Put ${which} back as it was on ${when}?`, { modal: true, detail: 'The whole file is replaced: what changed in it since is undone. It is kept as a snapshot first, so you can put it back the same way. Running tasks keep their settings.' }, 'Restore');
      if (!ok) return { restored: false };
      await cfg.restoreConfigSnapshot({ workspace: ctx.root, scope, name });
      return { restored: true };
    },

    // ---------- plugins (libraries) ----------

    /**
     * Picks a plugin's folder or its .yaml file (prowl's `.claude/prowl.yaml`), offers to start a plugin in a folder
     * without library.yaml, and asks who uses it. VS Code on Windows and Linux picks folders only when both are offered.
     */
    async $addLibrary() {
      const none = { added: null };
      const [uri] = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: true, canSelectMany: false, filters: { 'Plugin (library.yaml)': ['yaml', 'yml'] }, defaultUri: vscode.Uri.file(ctx.root), openLabel: 'Add as a plugin', title: 'A plugin: a folder of agents and scenarios (library.yaml), or its .yaml file' })) || [];
      if (!uri) return none;
      const isFile = /\.ya?ml$/i.test(uri.fsPath);
      const name = isFile ? cfg.libraryLabel(uri.fsPath) : path.basename(uri.fsPath);
      const create = !isFile && !(await exists(path.join(uri.fsPath, cfg.LIBRARY_FILE)));
      if (create) {
        const start = await vscode.window.showInformationMessage(`${name} has no ${cfg.LIBRARY_FILE}. Start a plugin there?`, { modal: true, detail: `An empty ${cfg.LIBRARY_FILE} is written; move agents and scenarios into it from the Agents or Scenarios page, or write them as in config.yaml.` }, 'Start a plugin');
        if (!start) return none;
      }
      const scope = await askScope(name);
      if (!scope) return none;
      const info = await libraries.addLibrary({ workspace: ctx.root, source: uri.fsPath, scope, create });
      return { added: info.label };
    },

    /** Stops listing a plugin; one installed from git can go from disk too, which another project listing it loses. */
    async $removeLibrary({ file, scope }: { file: string; scope: 'user' | 'project' }) {
      const label = cfg.libraryLabel(file);
      const where = scope === 'user' ? '~/.claudestrator/config.yaml' : "this project's config.yaml";
      const fromGit = await install.gitInstallOf({ file });
      const remove = 'Remove';
      const erase = 'Remove and delete its folder';
      const ok = fromGit
        ? await vscode.window.showWarningMessage(`Remove the plugin ${label}?`, { modal: true, detail: `It is taken out of ${where}. It was installed from ${fromGit.repo} into ${fromGit.dir}: delete that folder too, unless another project of yours still lists it. To keep it listed but not loaded, turn it off instead. If this project still runs one of its agents, nothing changes and you are told which.` }, remove, erase)
        : await vscode.window.showWarningMessage(`Remove the plugin ${label}?`, { modal: true, detail: `It is taken out of ${where}; the folder stays on disk. To keep it listed but not loaded, turn it off instead. If this project still runs one of its agents, nothing changes and you are told which.` }, remove);
      if (!ok) return { removed: false };
      await libraries.removeLibrary({ workspace: ctx.root, file, scope });
      // Still listed by the other config (this project's and yours both): the folder stays.
      const still = (await libraries.listLibraries({ workspace: ctx.root })).some((l) => l.file === file);
      if (ok === erase && fromGit && !still) await install.removeInstall({ dir: fromGit.dir });
      return { removed: true };
    },

    /** Turns a plugin off (it stays listed and does not load) or on again; no question asked, it is undone the same way. */
    async $setLibraryEnabled({ file, scope, enabled }: { file: string; scope: 'user' | 'project'; enabled: boolean }) {
      await libraries.setLibraryEnabled({ workspace: ctx.root, file, scope, enabled });
      return { changed: true };
    },

    /** Your value of a plugin's setting, into the config that lists it; undone like any change of config. */
    async $setPluginSetting({ file, path, value }: { file: string; path: string; value: unknown }) {
      await libraries.setPluginSetting({ workspace: ctx.root, file, path, value });
      return { changed: true };
    },

    /** The plugin's own value again. */
    async $resetPluginSetting({ file, path }: { file: string; path: string }) {
      await libraries.resetPluginSetting({ workspace: ctx.root, file, path });
      return { changed: true };
    },

    async $moveToLibrary({ library, agents = [], scenarios = [] }: { library: string; agents?: string[]; scenarios?: string[] }) {
      const what = [...scenarios.map((s) => `scenario ${s}`), ...agents.map((a) => `agent ${a}`)].join(', ');
      const ok = await vscode.window.showInformationMessage(`Move ${what} to the library ${cfg.libraryLabel(library)}?`, { modal: true, detail: 'It leaves this project\'s config.yaml and is kept in the library, with its instructions file; a scenario takes along the agents of this project it runs. The project keeps using it through the library. The same names in the library are replaced.' }, 'Move');
      if (!ok) return { moved: false, agents: [], scenarios: [] };
      return { moved: true, ...(await libraries.moveToLibrary({ workspace: ctx.root, library, agents, scenarios })) };
    },

    async $newAgent({ name, base, description, output, model, effort, standalone }: NewAgentParams) {
      const file = await cfg.addAgent({ workspace: ctx.root, name, base, description, output, model, effort, standalone });
      await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
    },


    async $editInstructions({ name }: { name: string }) {
      const r = await ctx.orch.config();
      if (!r.ok) throw new Error(r.errors[0]!.message);
      const file = await cfg.ensureInstructionsFile({ workspace: ctx.root, agentName: name, resolved: r.config.agents[name] });
      await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
    },

    /** What a scenario with these steps would run (approvals, review loop, warnings), before it is saved. */
    async $previewScenario({ agents, auto }: Rpc['previewScenario']['params']) {
      const r = await ctx.orch.config();
      if (!r.ok) throw new Error(r.errors[0]!.message);
      const pipeline = scenarioPipeline({ config: r.config, steps: agents, opts: { auto } });
      return { pipeline, outline: outline(pipeline) };
    },

    /** Opens what a scenario's step adds to its agent's instructions, moved into a file of its own first. */
    async $editStepInstructions({ scenario, agent }: { scenario: string; agent: string }) {
      const file = await cfg.ensureStepInstructionsFile({ workspace: ctx.root, scenario, agent });
      await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
    },

    async $setValue({ keyPath, value }: { keyPath: string[]; value: unknown }) {
      // The value itself is checked by the config validator when it is written.
      if (!Array.isArray(keyPath) || !keyPath.length || !keyPath.every((k) => typeof k === 'string' && k.length > 0)) throw new Error('invalid config path');
      const what = runsWhat(keyPath);
      const runs = keyPath[2] === 'worktree' ? textsIn(value).map((t) => `\n${t}`).join('') : '';
      if (what) await ctx.confirmRun({ message: `Change ${what}?`, detail: `${keyPath.join('.')}${runs}\n\nThis decides what agents and checks may do on your machine.` });
      await cfg.setProjectValue({ workspace: ctx.root, keyPath, value });
    },

    async $openConfig({ which }: { which: string }) {
      await openConfig(ctx.root, which);
    },
  } satisfies Partial<RpcHandlers>;
}

/** Agent fields that widen what an agent may run, reach or write. */
const AGENT_POWERS = new Set(['sandbox', 'tools', 'writable', 'mcpServers']);

/**
 * What a config key decides about the machine, when it is one that needs your yes before the page may write it: the
 * policy, a repo's checks, services and worktree setup (a whole repo or agent too, which holds them), an agent's
 * sandbox, tools, writable folders and MCP servers. Undefined for the rest.
 */
function runsWhat(keyPath: readonly string[]): string | undefined {
  const [section, , field] = keyPath;
  if (section === 'policy') return 'the sandbox and policy';
  if (section === 'repos' && (keyPath.length < 3 || field === 'gates' || field === 'services' || field === 'worktree')) return 'what a repo runs';
  if (section === 'agents' && (keyPath.length < 3 || (field !== undefined && AGENT_POWERS.has(field)))) return 'what an agent may do';
  return undefined;
}

/** The texts a value holds, at any depth: the commands of a worktree's setup. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(textsIn) : [];
}

/** The commands of `after` that `before` did not have (or had in another folder), as they would be typed. */
function newCommands({ before, after }: { before: readonly { cmd: string; dir?: string | undefined }[]; after: readonly { cmd: string; dir?: string | undefined }[] }): string[] {
  const key = (g: { cmd: string; dir?: string | undefined }): string => `${g.dir ?? ''}\0${g.cmd}`;
  const had = new Set(before.map(key));
  return after.filter((g) => !had.has(key(g))).map((g) => (g.dir ? `${g.dir}: ${g.cmd}` : g.cmd));
}

/** Opens your (`user`) or the workspace's config.yaml in an editor, written first with a comment when there is none. */
async function openConfig(root: string, which: string): Promise<void> {
  const file = which === 'user' ? cfg.userConfigFile() : cfg.projectConfigFile(root);
  if (!(await exists(file))) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, `# Claudestrator ${which === 'user' ? 'user' : 'workspace'} config. Later layers override earlier ones field by field:\n# built-in defaults → ~/.claudestrator/config.yaml → <workspace>/.claudestrator/config.yaml\n{}\n`);
  }
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}

export { configRpc, openConfig, newCommands };
