// Shared by the end-to-end tests: real git repos in a temp workspace, the real engine, runner and hook server,
// and a fake Claude CLI that plays the pipeline roles.
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

import { Engine } from '../../src/engine';
import { approveProjectConfig } from '../../src/config';
import { ClaudeRunner } from '../../src/runner';
import { HookServer } from '../../src/hookserver';
import { setChildEnv } from '../../src/git';
import { plainLauncher, type SandboxPolicy } from '../../src/sandbox';
import type { TranscriptItem } from '../../src/store';
import type { ComposerArgs } from '../../src/engine';
import type { EventOf, EventType, OrchEvent, TaskState } from '../../src/types';
import { resolveLayout, workspaceLayout } from '../../src/state';

/** What the engine emits for every transcript item of a running agent. */
interface OutputEvent {
  taskId: string;
  key: string;
  item: TranscriptItem;
}

const FAKE = path.join(__dirname, '..', 'fixtures', 'fake-claude.js');
fs.chmodSync(FAKE, 0o755);

// Its stderr is kept, not printed: a call a test expects to fail ("nothing was pushed") says nothing, and one that
// fails unexpectedly has it in its error.
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

function workspace(repos: string[], configYaml: string): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-e2e-')));
  for (const name of repos) {
    const dir = path.join(ws, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
    git(dir, 'add', '.');
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  }
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), configYaml);
  return ws;
}

/** What a current Claude Code accepts; a test leaves one out to see the engine get by without it. */
const CLI_FLAGS = ['--include-partial-messages', '--tools', '--setting-sources', '--name', '--effort', '--strict-mcp-config', '--json-schema'];

/** `workDir`: the engine keeps the tasks in the work directory of its home, as the hosts have it, not in `.orch`. */
async function harness(ws: string, env: Record<string, string> = {}, { flags = CLI_FLAGS, workDir = false, leaseRenewMs }: { flags?: string[]; workDir?: boolean; leaseRenewMs?: number } = {}) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-fake-state-'));
  // The config in the workspace is the user's own here: what it loosens, and its checks, are approved as they stand.
  await approveProjectConfig({ workspace: ws, home: state });
  setChildEnv({ ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', FAKE_STATE: state, FAKE_LOG: path.join(state, 'calls.ndjson'), ...env });
  const hooks = new HookServer();
  await hooks.listen();
  const runner = new ClaudeRunner({ command: () => FAKE, flags: () => new Set(flags), settingSources: () => ['project'], env: () => ({}) });
  // Checks and hooks run plainly here, with the policy they would get recorded; test/sandbox.test.ts runs the real one.
  const sandboxed: SandboxPolicy[] = [];
  const engine = new Engine({ workspace: ws, layout: workDir ? await resolveLayout({ workspace: ws, home: state }) : workspaceLayout(ws), home: state, runner, hooks, leaseRenewMs, account: () => runner.opts.env().CLAUDE_CONFIG_DIR || '', sandbox: (policy) => (sandboxed.push(policy), plainLauncher) });
  const outputs: OutputEvent[] = [];
  engine.on('output', (o: OutputEvent) => outputs.push(o));
  const calls = () => fs.readFileSync(path.join(state, 'calls.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { engine, hooks, outputs, state, calls, sandboxed };
}

/** The events of one type, narrowed to it. */
const only = <T extends EventType>(events: OrchEvent[], type: T): EventOf<T>[] => events.filter((e): e is EventOf<T> => e.type === type);

/** Runs a task to its next stop; the task is known to exist. */
async function runTask(engine: Engine, taskId: string): Promise<TaskState> {
  const s = await engine.run(taskId);
  assert.ok(s, 'the task ran');
  return s;
}

/** What the composer's preview says about a valid input; the test fails for an empty or rejected one. */
async function previewOf(engine: Engine, args: ComposerArgs) {
  const p = await engine.preview(args);
  assert.ok(p.ok && !('empty' in p), JSON.stringify(p));
  return p as Extract<typeof p, { pipeline: unknown }>;
}

/** A transcript field the test reads as text. */
const text = (v: unknown): string => String(v);

const waitFor = async <T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 20000): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
};

/**
 * Repos of `ws` with a bare origin each, a pre-push hook in the first, and a gh that opens PRs (`gh pr edit` answers
 * with `edit`): what publishing needs. What each PR opened with is in `<state>/pr-<repo>.args` and `.body`.
 */
function remoteSetup(ws: string, hook: string, { repos = ['api'], edit = 'exit 0' }: { repos?: string[]; edit?: string } = {}) {
  for (const name of repos) {
    const bare = path.join(ws, `${name}-remote.git`);
    git(ws, 'init', '-q', '--bare', bare);
    git(path.join(ws, name), 'remote', 'add', 'origin', bare);
    git(path.join(ws, name), 'push', '-q', 'origin', 'main');
  }
  const api = path.join(ws, repos[0]!);
  fs.writeFileSync(path.join(api, '.git', 'hooks', 'pre-push'), hook, { mode: 0o755 });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-gh-'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ncase "$1 $2" in "pr view") exit 1;; "pr create") printf '%s\\n' "$@" > "$FAKE_STATE/pr-$(basename "$PWD").args"; b=; for a in "$@"; do [ "$b" = --body-file ] && cp "$a" "$FAKE_STATE/pr-$(basename "$PWD").body"; b="$a"; done; echo "https://github.com/acme/$(basename "$PWD")/pull/7";; "pr edit") ${edit};; *) exit 0;; esac\n`, { mode: 0o755 });
  return { remote: path.join(ws, `${repos[0]}-remote.git`), api, path: `${bin}${path.delimiter}${process.env.PATH}` };
}

export type { OutputEvent };
export { CLI_FLAGS, FAKE, git, workspace, harness, only, remoteSetup, runTask, previewOf, text, waitFor };
