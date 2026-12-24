// Plugins from git, for the Plugins page: the catalog to pick from, a plugin's popup (its README, pictures and what its
// repository says), an install (from the catalog or a repository you name) once you allow what it runs, what is new
// upstream, and an update. core/plugin-install.ts and core/plugin-details.ts do it; this asks you.
import * as vscode from 'vscode';
import * as path from 'path';

import { exists } from '../../../core/src/files';
import * as libraries from '../../../core/src/library';
import * as install from '../../../core/src/plugin-install';
import * as details from '../../../core/src/plugin-details';
import type { CatalogPluginView, PluginCatalogView, PluginDetailsView, PluginState, PluginUpdates, RpcHandlers } from '../../../core/src/wire';
import type { RpcContext } from './context';
import { runningPlugins } from './plugin-pages';

/** How long what is new upstream is taken as known: a look at the Plugins page fetches no more often. */
const UPDATES_MS = 10 * 60_000;
/** How long a plugin's picture and popup are kept: opening it again reads nothing for ten minutes. */
const DETAILS_MS = 10 * 60_000;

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

  /** A plugin's picture, and its popup, by name, and when they were read. */
  const icons = new Map<string, { at: number; icon: Promise<string | null> }>();
  const popups = new Map<string, { at: number; view: Promise<details.PluginDetails> }>();
  const fresh = <T extends { at: number }>(m: Map<string, T>, key: string): T | undefined => {
    const v = m.get(key);
    return v && Date.now() - v.at < DETAILS_MS ? v : undefined;
  };
  const iconOf = (e: install.CatalogEntry): Promise<string | null> => {
    const known = fresh(icons, e.name);
    if (known) return known.icon;
    const icon = details.pluginIcon({ entry: e }).catch(() => null);
    icons.set(e.name, { at: Date.now(), icon });
    return icon;
  };

  const listed = () => libraries.listLibraries({ workspace: ctx.root });

  /** The listed libraries, each with the repository its folder was cloned from. */
  const listedWithOrigin = async () => Promise.all((await listed()).map(async (lib) => ({ lib, origin: await install.originOf({ dir: path.dirname(lib.file) }).catch(() => null) })));
  type Used = Awaited<ReturnType<typeof listedWithOrigin>>[number];
  /** Whether a listed library is this plugin of the catalog: by its name, or by where it was cloned from. */
  const isOf = (e: install.CatalogEntry, { lib, origin }: Used): boolean => lib.plugin?.name === e.name || (origin !== null && install.sameRepo(origin, e.repo));

  /**
   * The catalog's plugins as cards: whether this project lists one (its clone, a folder of yours cloned from its
   * repository, or a plugin of its name), or it is installed for another project; its publisher and its picture.
   */
  async function cards(entries: install.CatalogEntry[]): Promise<CatalogPluginView[]> {
    const uses = await listedWithOrigin();
    return Promise.all(
      entries.map(async (e) => {
        const isListed = uses.some((u) => isOf(e, u));
        const cloned = !isListed && (await exists(path.join(install.pluginsDir(), e.name, e.library)));
        return {
          name: e.name,
          title: e.title ?? e.name,
          needs: e.needs ?? [],
          gets: e.gets ?? [],
          description: e.description,
          repo: e.repo,
          setup: e.setup.map((s) => s.join(' ')),
          installed: isListed ? ('listed' as const) : cloned ? ('cloned' as const) : null,
          publisher: details.githubRepo(e.repo)?.owner ?? null,
          icon: await iconOf(e),
        };
      })
    );
  }

  return {
    async $pluginCatalog(): Promise<PluginCatalogView> {
      const { entries, online } = await install.readCatalog();
      return { plugins: await cards(entries), online };
    },

    /** A plugin of the catalog as its popup shows it; read again after ten minutes, or once it is installed or updated. */
    async $pluginDetails({ name }: { name: string }): Promise<PluginDetailsView> {
      const entry = (await install.readCatalog()).entries.find((e) => e.name === name);
      if (!entry) throw new Error(`The plugin catalog has no ${name}`);
      let known = fresh(popups, name);
      if (!known) {
        const view = details.pluginDetails({ entry });
        known = { at: Date.now(), view };
        popups.set(name, known);
        view.catch(() => popups.delete(name));
      }
      const [card] = await cards([entry]);
      return { ...card!, ...(await known.view), dir: path.join(install.pluginsDir(), entry.name) };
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
      popups.delete(source.name);
      icons.delete(source.name);
      try {
        const info = await libraries.addLibrary({ workspace: ctx.root, source: file, scope });
        return { added: info.label };
      } catch (e) {
        // A plugin no config could list goes, unless it was here before this.
        if (!cloned) await install.removeInstall({ dir }).catch(() => undefined);
        throw e;
      }
    },

    async $pluginStates(): Promise<Record<string, PluginState>> {
      const [{ entries }, uses] = await Promise.all([install.readCatalog(), listedWithOrigin()]);
      const running = runningPlugins();
      const rows = uses.map(async (u): Promise<[string, PluginState]> => {
        const { file } = u.lib;
        const e = entries.find((x) => isOf(x, u));
        const icon = e?.icon ? ((await details.folderIcon({ dir: path.dirname(file), icon: e.icon })) ?? (await iconOf(e))) : null;
        return [file, { icon, title: e?.title ?? null, publisher: e ? (details.githubRepo(e.repo)?.owner ?? null) : null, running: running.has(file) }];
      });
      return Object.fromEntries(await Promise.all(rows));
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
      icons.delete(g.name);
      popups.delete(g.name);
      return { updated: true };
    },
  } satisfies Partial<RpcHandlers>;
}

export { pluginInstallRpc, askScope };
