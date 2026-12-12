// Plugins from git, for the Plugins page: the catalog to pick from, an install (from it or from a repository you name)
// once you allow what it runs, what is new upstream, and an update. core/plugin-install.ts does it; this asks you.
import * as vscode from 'vscode';
import * as path from 'path';

import { exists } from '../../../core/src/files';
import * as libraries from '../../../core/src/library';
import * as install from '../../../core/src/plugin-install';
import type { PluginCatalogView, PluginUpdates, RpcHandlers } from '../../../core/src/wire';
import type { RpcContext } from './context';

/** How long what is new upstream is taken as known: a look at the Plugins page fetches no more often. */
const UPDATES_MS = 10 * 60_000;

/** Who uses a plugin: you in every project (the user config), or this project (its config, so teammates too). Null: neither. */
async function askScope(name: string): Promise<'user' | 'project' | null> {
  const scope = await vscode.window.showInformationMessage(`Use ${name} in…`, { modal: true, detail: 'All my projects: listed in ~/.claudestrator/config.yaml.\n\nThis project: listed in its .claudestrator/config.yaml, so teammates get it too (a folder inside the project is listed by a relative path).' }, 'All my projects', 'This project');
  return scope === 'This project' ? 'project' : scope === 'All my projects' ? 'user' : null;
}

/** What installing or updating runs, as the dialog that asks first lists it. */
const stepsText = (setup: install.GitSource['setup']): string => setup.map((s) => `  ${s.join(' ')}`).join('\n');

function pluginInstallRpc(ctx: RpcContext) {
  /** What is new upstream, by clone, and when it was looked at. */
  const behind = new Map<string, { at: number; behind: number | null }>();

  const listed = () => libraries.listLibraries({ workspace: ctx.root });

  return {
    async $pluginCatalog(): Promise<PluginCatalogView> {
      const [{ entries, online }, libs] = await Promise.all([install.readCatalog(), listed()]);
      const installs = await Promise.all(libs.map((l) => install.gitInstallOf({ file: l.file })));
      const plugins = await Promise.all(
        entries.map(async (e) => {
          const isListed = installs.some((g) => g && install.sameRepo(g.repo, e.repo));
          const cloned = !isListed && (await exists(path.join(install.pluginsDir(), e.name, e.library)));
          return { name: e.name, description: e.description, repo: e.repo, setup: e.setup.map((s) => s.join(' ')), installed: isListed ? ('listed' as const) : cloned ? ('cloned' as const) : null };
        })
      );
      return { plugins, online };
    },

    /**
     * Installs a plugin of the catalog, or one from a repository you name, and lists it where you say. What it clones
     * and runs is asked first, in the editor's own dialog: a page cannot say yes for you. One cloned already (for
     * another project) is listed without being cloned again.
     */
    async $installPlugin({ from, value }: { from: 'catalog' | 'url'; value: string }) {
      const none = { added: null };
      let source: install.GitSource;
      if (from === 'catalog') {
        const entry = (await install.readCatalog()).entries.find((e) => e.name === value);
        if (!entry) throw new Error(`The plugin catalog has no ${value}`);
        source = entry;
      } else source = install.sourceFromUrl(value);
      const dir = path.join(install.pluginsDir(), source.name);
      const cloned = await exists(path.join(dir, source.library));
      if (cloned) {
        const there = await install.gitInstallOf({ file: path.join(dir, source.library) });
        if (!there || !install.sameRepo(there.repo, source.repo)) throw new Error(`${dir} holds another plugin of that name${there ? `, from ${there.repo}` : ''}: remove it first`);
      } else {
        const runs = source.setup.length ? `, and then runs there, as you:\n\n${stepsText(source.setup)}\n\n` : '. Nothing in it runs to install it. ';
        const ok = await vscode.window.showWarningMessage(`Install ${source.name} from ${source.repo}?`, { modal: true, detail: `It is cloned into ${dir}${runs}A plugin's agents and its program run on your machine: install only one you trust.` }, 'Install');
        if (ok !== 'Install') return none;
      }
      const scope = await askScope(source.name);
      if (!scope) return none;
      const file = cloned ? path.join(dir, source.library) : await install.installFromGit({ source });
      try {
        const info = await libraries.addLibrary({ workspace: ctx.root, source: file, scope });
        return { added: info.label };
      } catch (e) {
        // A plugin no config could list goes, unless it was here before this.
        if (!cloned) await install.removeInstall({ dir }).catch(() => undefined);
        throw e;
      }
    },

    /** The libraries of this project installed from git, with what is new upstream; looked at no more than every ten minutes. */
    async $pluginUpdates(): Promise<PluginUpdates> {
      const out: PluginUpdates = {};
      await Promise.all(
        (await listed()).map(async (l) => {
          const g = await install.gitInstallOf({ file: l.file });
          if (!g) return;
          const known = behind.get(g.dir);
          if (!known || Date.now() - known.at > UPDATES_MS) behind.set(g.dir, { at: Date.now(), behind: await install.behindBy({ dir: g.dir }) });
          out[l.file] = { behind: behind.get(g.dir)!.behind };
        })
      );
      return out;
    },

    /** Brings a plugin installed from git up to its upstream and runs its catalog setup again, once you allow it. */
    async $updatePlugin({ file }: { file: string }) {
      const g = await install.gitInstallOf({ file });
      if (!g) throw new Error(`${file} was not installed from git: update it where it came from`);
      const entry = (await install.readCatalog()).entries.find((e) => install.sameRepo(e.repo, g.repo));
      const setup = entry ? entry.setup : [];
      const runs = setup.length ? `, and then runs there again, as you:\n\n${stepsText(setup)}\n\n` : '. ';
      const ok = await vscode.window.showWarningMessage(`Update ${g.name}?`, { modal: true, detail: `Its newest commits are pulled from ${g.repo} into ${g.dir}${runs}Agents already running keep what they started with.` }, 'Update');
      if (ok !== 'Update') return { updated: false };
      await install.updateFromGit({ dir: g.dir, setup });
      behind.delete(g.dir);
      return { updated: true };
    },
  } satisfies Partial<RpcHandlers>;
}

export { pluginInstallRpc, askScope };
