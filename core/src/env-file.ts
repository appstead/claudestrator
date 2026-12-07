// The secrets of a machine nobody sits at (a droplet): a file of `NAME=value` lines, `~/.claudestrator/env`, read by the
// command line before it starts or talks to the background engine, which then has them in its environment as the
// Jira, Bitbucket, GitHub and Claude Code tokens are read from there. What a shell's own environment has already wins,
// and only names of those tools are taken: the file is not a way to change PATH or what a process loads.
import * as fs from 'fs';
import * as path from 'path';

export const envFile = (home: string): string => path.join(home, '.claudestrator', 'env');

const NAME = /^(ATLASSIAN|BITBUCKET|JIRA|GH|GITHUB|GITLAB|GLAB|ANTHROPIC|CLAUDE_CODE|TELEGRAM|CLAUDESTRATOR)_[A-Z0-9_]+$/;

export interface EnvLines {
  vars: Record<string, string>;
  /** The lines (by number) and names that were not taken, and why. */
  skipped: string[];
}

/** `NAME=value`, `export NAME=value`, values bare or in single or double quotes; `#` starts a comment line. */
export function parseEnvFile(text: string): EnvLines {
  const vars: Record<string, string> = {};
  const skipped: string[] = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim().replace(/^export\s+/, '');
    if (line === '' || line.startsWith('#')) return;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) return void skipped.push(`line ${i + 1}: not NAME=value`);
    const name = m[1]!;
    if (!NAME.test(name)) return void skipped.push(`line ${i + 1}: ${name} is not a name of a tool Claudestrator reads`);
    let value = m[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) value = value.slice(1, -1);
    vars[name] = value;
  });
  return { vars, skipped };
}

export interface ApplyArgs {
  file: string;
  env: NodeJS.ProcessEnv;
}

/** Puts the file's names that `env` lacks into it. What was taken, and what was left out and why (by name, never the value). */
export async function applyEnvFile({ file, env }: ApplyArgs): Promise<{ applied: string[]; skipped: string[] }> {
  const text = await fs.promises.readFile(file, 'utf8').catch(() => null);
  if (text === null) return { applied: [], skipped: [] };
  const { vars, skipped } = parseEnvFile(text);
  const applied: string[] = [];
  for (const [name, value] of Object.entries(vars)) {
    if (env[name] !== undefined) continue;
    env[name] = value;
    applied.push(name);
  }
  // A secret other users can read is said, once: the file is the machine's keys.
  const mode = (await fs.promises.stat(file).catch(() => null))?.mode;
  if (mode !== undefined && process.platform !== 'win32' && (mode & 0o077) !== 0) skipped.push("it can be read by other users: chmod 600 it");
  return { applied, skipped };
}
