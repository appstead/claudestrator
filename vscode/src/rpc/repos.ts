// What the Repos page and the setup ask: the repos and their sync, the workspace, where the tasks are kept.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import { exists } from '../../../core/src/files';
import { activeGates, lastRuns } from '../../../core/src/gates';
import * as cfg from '../../../core/src/config';
import { findRepos, describeRepo, reposFromFolders, repoLayerOf, WORKSPACE_MAP, safeName } from '../../../core/src/setup';
import { conflictPrompt, deleteMerged, syncRepo } from '../../../core/src/sync';
import type { Orchestrator } from '../orchestrator';
import { settings } from '../settings';
import type { ReposData, RpcHandlers, SetupParams, SyncRun, Deleted } from '../../../core/src/wire';
import type { Gate } from '../../../core/src/types';
import type { ConfigLayer, RepoLayer } from '../../../core/src/config';
import { legacyState } from '../../../core/src/state-move';
import { projectLayout } from '../../../core/src/state';
import { type RpcContext, type Question, askModal } from './context';
import { newCommands } from './config';

/** A repo as the page sends it back from the setup wizard or the detected list. */
interface PickedRepo {
  name: string;
  path: string;
  role?: string | undefined;
  baseBranch?: string | undefined;
  gates?: Gate[] | undefined;
}

/** A context file: whether it is there, and about how many tokens it costs every agent (four characters each). */
async function tokensOf(file: string): Promise<{ exists: boolean; tokens?: number }> {
  const stat = await fs.promises.stat(file).catch(() => null);
  return stat ? { exists: true, ...(stat.isFile() && { tokens: Math.ceil(stat.size / 4) }) } : { exists: false };
}

/** Refuses names repos have already: writing one of them would replace what the config says about that repo. */
async function refuseTaken(ctx: Pick<RpcContext, 'orch' | 'root'>, names: readonly string[]): Promise<void> {
  const [r, { layer }] = await Promise.all([ctx.orch.config(), cfg.readProjectLayer(ctx.root)]);
  // The project's own too: a config with an error elsewhere resolves to no repos.
  const repos = new Set([...Object.keys(r.ok ? r.config.repos : {}), ...Object.keys(layer?.repos ?? {})]);
  const taken = names.filter((name) => repos.has(name));
  if (taken.length) throw new Error(`Not saved: there is a repository named ${taken.join(', ')} already. Pick another name, or remove that one first`);
}

/** Asks once, naming them, about the checks repos new to the config bring; one turned off runs nothing. */
async function confirmChecks(ctx: Pick<RpcContext, 'confirmRun'>, repos: readonly PickedRepo[]): Promise<void> {
  const lines = repos.flatMap((d) => newCommands({ before: [], after: (d.gates ?? []).filter((g) => g.enabled !== false) }).map((cmd) => `${d.name}: ${cmd}`));
  if (lines.length) await ctx.confirmRun({ message: `Run ${lines.length === 1 ? 'this check' : 'these checks'} of the repositories you add?`, detail: `${lines.join('\n')}\n\nThe checks run on your machine when an agent finishes.` });
}

function reposRpc(ctx: RpcContext) {

  // ---------- sync ----------

  /**
   * Pulls origin's default branch into each named repo, side by side, and finds its merged branches. The run is kept
   * for the deletion that follows: the page names what to delete by id, and only what this run found can go.
   */
  /** Whether a task is not finished (its branch is not for Sync to delete), as of the engine at hand. */
  const unfinishedCheck = (): (taskId: string) => Promise<boolean> => {
    const engine = ctx.engine;
    return async (taskId) => {
      const s = await engine.svc.state(taskId).catch(() => null);
      return Boolean(s && s.status !== 'done');
    };
  };

  /** The run the page answers: the last one, by its id. */
  const syncRunOf = (runId: string): SyncRun => {
    if (!ctx.syncRun || ctx.syncRun.runId !== runId) throw new Error('This sync is no longer the last one: run it again');
    return ctx.syncRun;
  };

  return {

    // ---------- repos ----------

    async $repos(): Promise<ReposData> {
      const r = await ctx.orch.config();
      const configured = r.ok ? r.config.repos : {};
      const status = r.ok ? await ctx.engine.repoStatus() : [];
      const running = ctx.engine.serviceStatus();
      const known = new Set(Object.values(configured).map((x) => path.resolve(ctx.root, x.path)));
      const names = new Set(Object.keys(configured));
      // Offered under a name no repo has: `libs/api` next to a configured `services/api` is `api-2`.
      const free = (name: string): string => {
        let out = name;
        for (let n = 2; names.has(out); n++) out = `${name}-${n}`;
        names.add(out);
        return out;
      };
      const detected = ctx.root ? (await findRepos(ctx.root)).filter((d) => !known.has(d.dir)).map((d) => ({ ...d, name: free(d.name) })) : [];
      const ctxDir = path.join(ctx.root, cfg.CONFIG_DIR);
      return {
        ok: r.ok,
        errors: r.ok ? [] : r.errors.map((e) => e.message),
        repos: await Promise.all(
          Object.values(configured).map(async ({ services, worktree, ...x }) => {
            const [found, ran] = await Promise.all([describeRepo(path.resolve(ctx.root, x.path)), lastRuns(ctx.engine.layout.gates, x.name)]);
            return {
              ...x,
              status: status.find((s) => s.name === x.name),
              suggested: found.gates,
              stack: found.stack,
              worktreeSetup: worktree?.setup ?? [],
              lastRuns: ran,
              services: services.map((s) => ({ name: s.name, run: s.run, from: s.from, state: running.find((y) => y.repo === x.name && y.name === s.name)?.state ?? null })),
              servicesWaiting: ctx.engine.serviceWaits.get(`checks:${x.name}`) ?? [],
            };
          })
        ),
        detected,
        context: r.ok ? await Promise.all(r.config.context.map(async (f) => ({ file: f, rel: path.relative(ctx.root, f), ...(await tokensOf(f)), ref: path.relative(ctxDir, f) }))) : [],
        baseBranch: r.ok ? r.config.baseBranch : 'main',
        repoSets: r.ok ? r.config.repoSets : {},
      };
    },

    async $syncRepos({ repos }: { repos: string[] }): Promise<SyncRun> {
      const r = await ctx.orch.config();
      if (!r.ok) throw new Error(`The config has errors: ${r.errors.map((e) => e.message).join('; ')}`);
      const unknown = repos.filter((name) => !r.config.repos[name]);
      if (unknown.length) throw new Error(`${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not configured here`);
      const taskUnfinished = unfinishedCheck();
      const results = await Promise.all(repos.map((name) => syncRepo({ repo: name, dir: path.resolve(ctx.root, r.config.repos[name]!.path) }, { taskUnfinished })));
      ctx.syncRun = { runId: crypto.randomUUID(), repos: results };
      return ctx.syncRun;
    },

    async $syncDelete({ runId, ids }: { runId: string; ids: string[] }): Promise<Deleted[]> {
      const run = syncRunOf(runId);
      const out: Deleted[] = [];
      // Checked again now: a task may have taken a branch between the sync and this delete.
      const taskUnfinished = unfinishedCheck();
      for (const repo of run.repos) {
        const chosen = repo.merged.filter((b) => ids.includes(b.id));
        if (chosen.length) out.push(...(await deleteMerged({ dir: repo.dir, branches: chosen, opts: { taskUnfinished } })));
      }
      // What is gone is not offered again.
      const gone = new Set(out.filter((d) => d.ok).map((d) => d.id));
      ctx.syncRun = { ...run, repos: run.repos.map((x) => ({ ...x, merged: x.merged.filter((b) => !gone.has(b.id)) })) };
      return out;
    },

    async $syncResolve({ runId, repo }: { runId: string; repo: string }) {
      const x = syncRunOf(runId).repos.find((y) => y.repo === repo);
      if (!x || x.pull.kind !== 'conflict') throw new Error(`${repo} has no merge waiting on conflicts`);
      const prompt = conflictPrompt({ repo, dir: x.dir, branch: x.pull.branch, base: x.pull.base, files: x.pull.files });
      // Claude runs in the terminal itself, as for Fix in chat: the prompt is an argument, never shell text.
      await ctx.orch.terminals.open({
        kind: 'merge',
        title: `Merge · ${repo}`,
        repo,
        command: ctx.orch.health.claudeCommand(),
        args: (settings) => [prompt, '--settings', settings],
        cwd: x.dir,
        env: ctx.orch.accounts.terminalEnv(),
        icon: 'git-merge',
      });
    },

    async $saveRepo({ name, oldName, layer }: { name?: string; oldName?: string; layer: RepoLayer & { worktreeSetup?: string[] } }) {
      if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('Repo names use letters, digits, dots, dashes and underscores');
      const before = await ctx.orch.config();
      if (oldName && oldName !== name) await refuseTaken(ctx, [name]);
      const named = (await cfg.readProjectLayer(ctx.root)).layer?.repos?.[oldName || name]?.baseBranch !== undefined;
      const clean: RepoLayer = {
        ...(layer.role && { role: layer.role }),
        ...(layer.path && layer.path !== name && { path: layer.path }),
        // The workspace's own base is said once, for all of them, unless this repo's entry already says it.
        ...(layer.baseBranch && (named || !before.ok || layer.baseBranch !== before.config.baseBranch) && { baseBranch: layer.baseBranch }),
        ...(layer.worktreeSetup && { worktree: { setup: layer.worktreeSetup } }),
        gates: (layer.gates || []).filter((g) => g.name && g.cmd).map((g) => ({ name: g.name, cmd: g.cmd, ...(g.enabled === false && { enabled: false }), ...(g.dir && { dir: g.dir }), ...(g.when && { when: g.when }), ...(g.timeout !== undefined && { timeout: g.timeout }) })),
      };
      if (!clean.gates!.length) delete clean.gates;
      const was = before.ok ? before.config.repos[oldName || name] : undefined;
      // A check turned off runs nothing, so one turned on is asked about like a new one.
      const added = newCommands({ before: was ? activeGates(was) : [], after: (clean.gates ?? []).filter((g) => g.enabled !== false) });
      const setup = (layer.worktreeSetup ?? []).filter((cmd) => !was?.worktree?.setup?.includes(cmd));
      if (added.length) {
        await ctx.confirmRun({ message: `Run ${added.length === 1 ? 'this check' : 'these checks'} in ${name}?`, detail: `${added.join('\n')}\n\nThe checks run on your machine when an agent finishes.` });
      }
      if (setup.length) {
        await ctx.confirmRun({ message: `Run this in every task's worktree of ${name}?`, detail: `${setup.join('\n')}\n\nIt runs on your machine before the task's first step.` });
      }
      await cfg.setRepo({ workspace: ctx.root, name, layer: clean, oldName });
    },

    async $removeRepo({ name }: { name: string }) {
      const ok = await vscode.window.showWarningMessage(`Remove "${name}" from Claudestrator?`, { modal: true, detail: 'Only the config entry is removed; the folder and its git history stay as they are.' }, 'Remove');
      if (ok) await cfg.setRepo({ workspace: ctx.root, name, layer: undefined });
    },

    /** Folder picker anywhere on disk: picked repos, or the repos inside picked folders, ready to confirm. */
    async $pickRepos({ forSetup }: { forSetup?: boolean } = {}) {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: true,
        defaultUri: vscode.Uri.file(path.dirname(ctx.root)),
        openLabel: 'Add repositories',
        title: 'Pick a git repository, several, or a folder that contains repositories',
      });
      if (!picked || !picked.length) return null;
      const r = await ctx.orch.config();
      const existing = !forSetup && r.ok ? Object.values(r.config.repos) : [];
      return reposFromFolders({ root: ctx.root, folders: picked.map((u) => u.fsPath), taken: { names: existing.map((x) => x.name), dirs: existing.map((x) => path.resolve(ctx.root, x.path)) } });
    },

    async $revealState() {
      await ctx.engine.layout.ensure();
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(ctx.engine.layout.root, path.basename(ctx.engine.layout.own))));
    },

    async $moveState() {
      return moveState({ orch: ctx.orch, confirm: (q) => ctx.confirm(q) });
    },

    async $pickWorkspace() {
      const [uri] = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, defaultUri: vscode.Uri.file(ctx.root || os.homedir()), openLabel: 'Use as Claudestrator workspace', title: 'The folder that holds your repos and .claudestrator/config.yaml' })) || [];
      if (!uri) return null;
      await settings().update('workspaceFolder', uri.fsPath, vscode.ConfigurationTarget.Global);
      await ctx.orch.rebuild();
      return uri.fsPath;
    },

    async $addDetected({ repos }: { repos: PickedRepo[] }) {
      const picked = repos.map((d) => ({ ...d, name: safeName(d.name) }));
      await refuseTaken(ctx, picked.map((d) => d.name));
      await confirmChecks(ctx, picked);
      for (const d of picked) await cfg.setRepo({ workspace: ctx.root, name: d.name, layer: repoLayerOf(d) });
    },

    async $runGates({ name, force }: { name: string; force?: boolean }) {
      return ctx.engine.runGatesNow(name, force);
    },

    async $addContext() {
      const picked = await vscode.window.showOpenDialog({ canSelectMany: true, defaultUri: vscode.Uri.file(ctx.root), openLabel: 'Give to every agent', filters: { 'Text files': ['md', 'txt', 'yaml', 'yml', 'json'] } });
      if (!picked) return;
      const r = await ctx.orch.config();
      const current = r.ok ? r.config.context : [];
      const all = [...new Set([...current, ...picked.map((u) => u.fsPath)])].map((f) => cfg.configRelative(ctx.root, f));
      await cfg.setProjectValue({ workspace: ctx.root, keyPath: ['context'], value: all });
    },

    async $removeContext({ file }: { file: string }) {
      const r = await ctx.orch.config();
      const rest = (r.ok ? r.config.context : []).filter((f) => f !== file).map((f) => cfg.configRelative(ctx.root, f));
      await cfg.setProjectValue({ workspace: ctx.root, keyPath: ['context'], value: rest.length ? rest : undefined });
    },

    async $createWorkspaceMap() {
      const file = path.join(ctx.root, cfg.CONFIG_DIR, 'workspace.md');
      const r = await ctx.orch.config();
      if (!(await exists(file))) {
        const repos = r.ok ? await Promise.all(Object.values(r.config.repos).map(async (x) => ({ name: x.name, path: x.path, ...(await describeRepo(path.resolve(ctx.root, x.path))) }))) : [];
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, WORKSPACE_MAP(repos));
      }
      const current = r.ok ? r.config.context : [];
      if (!current.includes(file)) {
        await cfg.setProjectValue({ workspace: ctx.root, keyPath: ['context'], value: [...current, file].map((f) => cfg.configRelative(ctx.root, f)) });
      }
      await vscode.window.showTextDocument(vscode.Uri.file(file));
    },

    // ---------- setup ----------

    async $detect() {
      if (!ctx.root) return { repos: [] };
      return { root: ctx.root, repos: await findRepos(ctx.root) };
    },

    async $setup({ repos, language, gitMode, map, baseBranch }: SetupParams) {
      const layer: ConfigLayer = {
        ...(language && language !== 'English' && { language }),
        ...(baseBranch && baseBranch !== 'main' && { baseBranch }),
        ...(gitMode && gitMode !== 'branch' && { git: { mode: gitMode } }),
        repos: Object.fromEntries((repos || []).map((d) => [safeName(d.name), repoLayerOf(d, baseBranch || 'main')])),
        ...(map && { context: ['./workspace.md'] }),
      };
      if (!Object.keys(layer.repos!).length) delete layer.repos;
      await confirmChecks(ctx, repos || []);
      const file = await cfg.createProjectConfig({ workspace: ctx.root, layer, header: ' Claudestrator workspace config. Edit it here or in the Claudestrator dashboard.\n Layers: built-in defaults → ~/.claudestrator/config.yaml → this file.' });
      if (map) {
        const mapFile = path.join(ctx.root, cfg.CONFIG_DIR, 'workspace.md');
        if (!(await exists(mapFile))) await fs.promises.writeFile(mapFile, WORKSPACE_MAP(repos || []));
      }
      return { file };
    },
  } satisfies Partial<RpcHandlers>;
}

/**
 * Moves the project's tasks out of the workspace's `.orch` once `confirm` says yes, then makes the engine anew on
 * their new folder.
 */
async function moveState({ orch, confirm = askModal }: { orch: Pick<Orchestrator, 'engine' | 'rebuild'>; confirm?: (q: Question) => Promise<boolean> }): Promise<{ moved: boolean; unrepaired: string[]; kept: string[] }> {
  const engine = orch.engine;
  if (!engine) throw new Error('Open a folder to use Claudestrator');
  const { tasks, worktrees } = await legacyState(engine.workspace);
  const to = (await projectLayout({ workspace: engine.workspace })).root;
  const what = tasks.length ? 'Their logs, plans, reports and transcripts' : 'The earlier versions of its config';
  const yes = await confirm({
    message: tasks.length ? `Move ${tasks.length === 1 ? 'this project\'s task' : `this project's ${tasks.length} tasks`} out of .orch?` : "Move what this project's .orch still holds?",
    detail: `${what}${worktrees.length ? `, and ${worktrees.length} worktree${worktrees.length === 1 ? '' : 's'}` : ''}, go to the project's folder in the work directory, ${to}, out of your repos; git is told where each worktree went. The logs of checks run outside a task are dropped. A step's "Continue in terminal" may no longer find its session in a worktree that moved.`,
    action: 'Move',
  });
  if (!yes) return { moved: false, unrepaired: [], kept: [] };
  const r = await engine.moveState();
  await orch.rebuild();
  return { moved: true, unrepaired: r.unrepaired, kept: r.kept };
}

export { reposRpc, moveState };
