// The pages plugins bring: each served by the plugin's backend, a program of its folder run with this host's Node once
// you allowed it in the editor's own dialog. core/plugin-backends.ts runs them; this answers the page.
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import * as libraries from '../../../core/src/library';
import { fileApprovals, PluginBackends, type BackendSpec } from '../../../core/src/plugin-backends';
import type { PluginMenu, RpcHandlers } from '../../../core/src/wire';
import { pluginLauncher } from '../cli-install';
import type { RpcContext } from './context';

let backends: PluginBackends | null = null;

/** One set of backends per host, stopped as the extension goes. */
function backendsOf(ctx: RpcContext): PluginBackends {
  if (backends) return backends;
  const made = new PluginBackends({
    approvals: fileApprovals(path.join(os.homedir(), '.claudestrator', 'plugin-backends.json')),
    // VS Code's Electron (and the JetBrains sidecar's Node, the desktop's Bun) runs a script as Node.
    runtime: { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } },
    // The command line, whether or not you installed it: a review the plugin starts is a task of this window's.
    env: async () => {
      const launcher = ctx.orch.background.cliLauncher();
      const cli = launcher ? await pluginLauncher(launcher) : null;
      return { CLAUDESTRATOR_WORKSPACE: ctx.root, ...(cli && { CLAUDESTRATOR_CLI: cli }) };
    },
  });
  backends = made;
  ctx.context.subscriptions.push({
    dispose: () => {
      made.dispose();
      if (backends === made) backends = null;
    },
  });
  return made;
}

/** The library files of the plugins whose program runs in this window. */
const runningPlugins = (): Set<string> => backends?.running() ?? new Set();

/** The plugin a page belongs to, when this project loads it and it has a backend. */
async function specOf(ctx: RpcContext, file: string): Promise<BackendSpec> {
  const l = (await libraries.listLibraries({ workspace: ctx.root })).find((x) => x.file === file);
  const p = l && l.plugin;
  if (!l || !p) throw new Error('This project lists no such plugin');
  if (!l.enabled) throw new Error(`${p.name} is turned off: turn it on in Plugins`);
  if (p.missing.length) throw new Error(`${p.name} needs a newer Claudestrator (${p.missing.join(', ')})`);
  if (!p.backend) throw new Error(`${p.name} has no backend to serve its pages`);
  return { file: l.file, plugin: p.name, script: p.backend.script, args: p.backend.args };
}

/** The pages of the plugins this project loads, for the side rail: under its menu's item, or its name's. */
async function pluginMenus(root: string | null): Promise<PluginMenu[]> {
  if (!root) return [];
  const libs = await libraries.listLibraries({ workspace: root }).catch(() => []);
  // One plugin's menu that cannot be made leaves that plugin out of the rail, not the whole overview.
  return libs.flatMap((l): PluginMenu[] => {
    try {
      const p = l.plugin;
      if (!l.enabled || !p || p.missing.length || !p.backend || !p.pages.length) return [];
      const icon = p.menu?.icon;
      const pages = p.pages.map((pg) => ({ page: pg.id, title: pg.title, ...(pg.icon && { icon: pg.icon }) }));
      return [{ file: l.file, plugin: p.name, title: p.menu?.title ?? p.name, ...(icon && { icon }), pages }];
    } catch {
      return [];
    }
  });
}

/**
 * Where the window's frame reaches a backend's page. VS Code Remote (SSH, WSL, a container): the backend listens on the
 * remote machine, and the window reaches it through the port VS Code forwards, maybe under a path of its own. Locally
 * the address stays as it is. Only the backend's origin goes through VS Code: its Uri.toString() encodes a query's = and
 * &, and the page would find no token in it.
 */
async function externalUrl(url: string): Promise<string> {
  const local = new URL(url);
  const forwarded = new URL((await vscode.env.asExternalUri(vscode.Uri.parse(local.origin))).toString());
  return `${forwarded.origin}${forwarded.pathname.replace(/\/$/, '')}${local.pathname}${local.search}`;
}

function pluginPagesRpc(ctx: RpcContext) {
  return {
    $pluginPage: async ({ file, page }: { file: string; page: string }) => {
      const open = await backendsOf(ctx).open({ spec: await specOf(ctx, file), page });
      if (!('url' in open)) return open;
      return { url: await externalUrl(open.url) };
    },
    $allowPluginBackend: async ({ file }: { file: string }) => {
      const spec = await specOf(ctx, file);
      await ctx.confirmRun({
        message: `Let the plugin ${spec.plugin} run its program?`,
        detail: `${[spec.script, ...spec.args].join(' ')}\n\nfrom ${path.dirname(spec.file)}, with this editor's Node, as you. It serves the plugin's pages and can do what you can on this machine. Allow it only for a plugin you trust.`,
      });
      await backendsOf(ctx).allow(spec);
    },
  } satisfies Partial<RpcHandlers>;
}

export { pluginPagesRpc, pluginMenus, runningPlugins };
