// Where the Bash guard (guard.ts) lets a command write: inside a write root and out of git metadata, Claudestrator's
// files and what runs outside the sandbox, and how it names a path it refuses.
import * as os from 'os';
import * as path from 'path';
import type { GuardContext } from './guard';

/**
 * Whether a path is in git metadata: a `.git` folder in any case (macOS and Windows file systems ignore it), with the
 * trailing dots or spaces Windows drops, by the stream name Windows also opens it by (`.git::$INDEX_ALLOCATION`), and
 * by its short name (`GIT~1`).
 */
const inGitMetadata = (p: string): boolean =>
  p.split(/[\\/]/).some((s) => {
    const name = s.replace(/:.*$/s, '').replace(/[. ]+$/, '').toLowerCase();
    return name === '.git' || /^git~\d+$/.test(name);
  });

/** A file named by what a server sends (`curl -J`, `wget -r`): nobody can check it before. */
const FROM_SERVER = '$NAME_FROM_SERVER';

const TEMP_DIRS = (): string[] => [...new Set([path.resolve(os.tmpdir()), '/tmp', '/private/tmp'])];

const within = (abs: string, root: string): boolean => abs === root || abs.startsWith(root + path.sep);

/**
 * Paths as the file system compares them: macOS and Windows ignore case by default, so `.CLAUDE/settings.json` is
 * `.claude/settings.json` once written. Folding on a case-sensitive volume there only refuses a little more.
 */
const CASELESS = process.platform === 'darwin' || process.platform === 'win32';
const fold = (p: string): string => (CASELESS ? p.toLowerCase() : p);
const inside = (abs: string, root: string): boolean => within(fold(abs), fold(root));

/**
 * Whether a path is a CLAUDE.local.md, at any depth and in any case (with the trailing dots or spaces Windows drops):
 * instructions the next agent's session loads, and git-ignored, so no diff shows a change.
 */
const localInstructions = (p: string): boolean => path.basename(p).replace(/[. ]+$/, '').toLowerCase() === 'claude.local.md';

/**
 * What a path of `Engine.runsOutside` is: a plugin's folder (one of `pluginDirs`), Claude Code's or VS Code's settings,
 * its local instructions, or the hooks folder git runs.
 */
const outsideLabel = (p: string, pluginDirs: readonly string[] = []): string =>
  pluginDirs.includes(p)
    ? "a plugin's backend, the program the dashboard runs for its pages"
    : localInstructions(p)
    ? "Claude Code's local instructions (CLAUDE.local.md) of the repo"
    : /(^|[\\/])(\.claude|\.mcp\.json)$/i.test(p)
      ? "Claude Code's settings and MCP servers of the repo"
      : /(^|[\\/])\.vscode$/i.test(p)
        ? "VS Code's settings and tasks of the repo"
        : 'the hooks folder git runs';

/** Why an agent does not write a CLAUDE.local.md. */
const LOCAL_INSTRUCTIONS = "CLAUDE.local.md holds instructions the next agent's session loads, and it is git-ignored, so no diff shows a change; a change there is yours to make";

/** What a write there would change that is not an agent's: git metadata, or what runs outside the sandbox. Null: none. */
function ownedBy(abs: string, ctx: GuardContext): string | null {
  if (inGitMetadata(abs)) return 'git metadata';
  const root = (ctx.runsOutside || []).find((h) => inside(abs, path.resolve(h)));
  return root ? `${outsideLabel(root, ctx.pluginDirs)}, which run outside the sandbox` : null;
}

/**
 * For an agent's command that writes the repo's Claude Code or VS Code settings: the way that works. Its Write or Edit
 * tool is refused too, but Claudestrator keeps that change and puts it to the user; a command's is lost.
 */
function settingsWay(abs: string, ctx: GuardContext): string {
  const root = (ctx.runsOutside || []).find((h) => inside(abs, path.resolve(h)));
  return root && /^\.(claude|mcp\.json|vscode)$/i.test(path.basename(root)) ? '. To change it, use the Write or Edit tool instead: Claudestrator keeps that change and puts it to the user when your step ends' : '';
}

export { CASELESS, FROM_SERVER, LOCAL_INSTRUCTIONS, TEMP_DIRS, fold, inGitMetadata, inside, localInstructions, outsideLabel, ownedBy, settingsWay, within };
