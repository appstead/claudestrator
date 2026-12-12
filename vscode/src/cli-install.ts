// The `claudestrator` command on your PATH: a small launcher that runs this build's command line with this build's
// Node. The extension's folder changes with each update, so each start rewrites a launcher it wrote before (and
// leaves alone a file of that name it did not write).
import * as fs from 'fs';
import * as path from 'path';

import type { EngineHost } from '../../core/src/daemon/discovery';

/** The first lines of a launcher this code wrote: one without it is not ours to rewrite. */
const MARK = 'claudestrator launcher';

export interface LauncherArgs {
  home: string;
  platform: NodeJS.Platform;
  /** Windows' %LOCALAPPDATA%, where the launcher goes there. */
  localAppData?: string | undefined;
  /** The Node that runs it (VS Code's own, as Node) and the command line's script. */
  node: string;
  script: string;
  host: EngineHost;
  version: string;
  /** The workspace folder it uses when none is found from where it runs (the desktop app's directory); null: none. */
  workspace: string | null;
}

/** Where the launcher goes: ~/.local/bin/claudestrator, or %LOCALAPPDATA%\claudestrator\claudestrator.cmd. */
export function launcherPath({ home, platform, localAppData }: Pick<LauncherArgs, 'home' | 'platform' | 'localAppData'>): string {
  return platform === 'win32' ? path.win32.join(localAppData || path.win32.join(home, 'AppData', 'Local'), 'claudestrator', 'claudestrator.cmd') : path.posix.join(home, '.local', 'bin', 'claudestrator');
}

const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export function launcherText({ platform, node, script, host, version, workspace }: LauncherArgs): string {
  if (platform === 'win32') {
    return ['@echo off', `rem ${MARK}: written by Claudestrator, and rewritten as it updates.`, `set "CLAUDESTRATOR_CLI_HOST=${host}"`, `set "CLAUDESTRATOR_CLI_VERSION=${version}"`, ...(workspace ? [`set "CLAUDESTRATOR_CLI_WORKSPACE=${workspace}"`] : []), 'set "ELECTRON_RUN_AS_NODE=1"', `"${node}" "${script}" %*`, ''].join('\r\n');
  }
  return ['#!/bin/sh', `# ${MARK}: written by Claudestrator, and rewritten as it updates.`, `CLAUDESTRATOR_CLI_HOST=${host} CLAUDESTRATOR_CLI_VERSION=${sq(version)}${workspace ? ` CLAUDESTRATOR_CLI_WORKSPACE=${sq(workspace)}` : ''} ELECTRON_RUN_AS_NODE=1 exec ${sq(node)} ${sq(script)} "$@"`, ''].join('\n');
}

interface OnPathArgs {
  dir: string;
  PATH: string;
  platform: NodeJS.Platform;
}

/** Whether the folder is on the PATH, as a shell would find the command there. */
export function onPath({ dir, PATH, platform }: OnPathArgs): boolean {
  const norm = (p: string): string => (platform === 'win32' ? p.replace(/[\\/]+$/, '').toLowerCase() : p.replace(/\/+$/, ''));
  return PATH.split(platform === 'win32' ? ';' : ':').some((p) => norm(p) === norm(dir));
}

async function write(file: string, text: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, text, { mode: 0o755 });
  await fs.promises.rename(tmp, file);
}

/** Writes the launcher; a file of that name that is not one of ours stays, and the install says why. */
export async function installLauncher(args: LauncherArgs): Promise<{ file: string; onPath: boolean }> {
  const file = launcherPath(args);
  const before = await fs.promises.readFile(file, 'utf8').catch(() => null);
  if (before !== null && !before.includes(MARK)) throw new Error(`${file} is there already, and Claudestrator did not write it: move it, then install again`);
  await write(file, launcherText(args));
  return { file, onPath: onPath({ dir: path.dirname(file), PATH: process.env.PATH || '', platform: args.platform }) };
}

/**
 * The command line a plugin's backend runs, installed or not: the same launcher, this build's, in the plugin folder of
 * ~/.claudestrator and on no PATH. Rewritten each time, so it never runs another build.
 */
export async function pluginLauncher(args: LauncherArgs): Promise<string> {
  const file = path.join(args.home, '.claudestrator', 'plugin-cli', args.platform === 'win32' ? 'claudestrator.cmd' : 'claudestrator');
  const text = launcherText(args);
  if ((await fs.promises.readFile(file, 'utf8').catch(() => null)) !== text) await write(file, text);
  return file;
}

/**
 * Rewrites a launcher of ours that runs another build of this host; true when it did. None there, not ours, or one
 * installed from the other host (VS Code, a JetBrains IDE): nothing, as the last install chose.
 */
export async function refreshLauncher(args: LauncherArgs): Promise<boolean> {
  const file = launcherPath(args);
  const before = await fs.promises.readFile(file, 'utf8').catch(() => null);
  const text = launcherText(args);
  if (before === null || !before.includes(MARK) || !before.includes(`CLAUDESTRATOR_CLI_HOST=${args.host}`) || before === text) return false;
  await write(file, text);
  return true;
}
