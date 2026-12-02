// What is known about the Claude Code CLI before a session starts: the oldest release the engine runs, and the flags
// its `--help` lists. Apart from the runner so that the environment probe (`env.ts`) needs neither it nor MCP.

/**
 * The oldest Claude Code the engine runs: 2.1.302 denies in -p a call nobody approved, 2.1.295 honours a hook's
 * `onFailure: "block"` (a guard that cannot answer blocks the call), 2.1.259 names the messages a result answers.
 */
const MIN_CLAUDE_VERSION = '2.1.302';

/** Why a Claude Code version cannot run agents (`2.1.290 (Claude Code)`), or null when it can or is not a release number. */
function versionProblem(version: string | undefined): string | null {
  const m = (version || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  const have = [Number(m[1]), Number(m[2]), Number(m[3])];
  const need = MIN_CLAUDE_VERSION.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (have[i]! > need[i]!) return null;
    if (have[i]! < need[i]!) return `Claude Code ${m[0]} is older than ${MIN_CLAUDE_VERSION}, which Claudestrator needs to guard the agents; update it (claude update)`;
  }
  return null;
}

/** Parses `claude --help` into the set of long flags this CLI version accepts. */
function parseFlags(helpText: string): Set<string> {
  return new Set((helpText.match(/--[a-z][a-z-]+/g) || []).map((f) => f));
}

/**
 * The Claude Code settings a session loads for a task, when they are not the host's own choice: the code of a pull
 * request is someone else's, so its `.claude/settings.json` (hooks, env, an MCP file) must not run here, and only the
 * user's are loaded. Undefined: the host's setting stands.
 */
function settingSourcesFor(source: { kind: string }): string[] | undefined {
  return source.kind === 'pr' ? ['user'] : undefined;
}

export { MIN_CLAUDE_VERSION, parseFlags, settingSourcesFor, versionProblem };
