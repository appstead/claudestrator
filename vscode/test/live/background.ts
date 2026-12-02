// A live run of a task in the background engine, against the Claude Code CLI installed here (`npm run test:live`; a
// few cents on haiku). No window: the `claudestrator` command line starts the engine, which runs on its own as a process
// of its own, and each command after it is a new process that reaches it over its socket. It checks what the fake CLI
// cannot: that an engine started outside any editor finds Claude Code (through your shell's PATH, unless CLAUDE_PATH
// names it) and its sign-in, that real agents run there to their questions and past them, and that the work is
// committed on the task branch.
import * as assert from 'node:assert/strict';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { alive, daemonPaths, prepareDirs, readInfo } from '../../../core/src/daemon/discovery';
import type { TaskReport } from '../../../core/src/bridge';

const CLI = path.join(__dirname, '..', '..', 'daemon', 'cli.js');
const TIMEOUT_S = 600;
const GIT_ENV = { GIT_AUTHOR_NAME: 'live', GIT_AUTHOR_EMAIL: 'live@example.com', GIT_COMMITTER_NAME: 'live', GIT_COMMITTER_EMAIL: 'live@example.com' };
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } }).trim();

function workspace(): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-live-bg-')));
  git(ws, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(ws, 'package.json'), `${JSON.stringify({ name: 'greet', version: '1.0.0', private: true }, null, 2)}\n`);
  git(ws, 'add', '.');
  git(ws, 'commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(
    path.join(ws, '.claudestrator', 'config.yaml'),
    `pipeline: [planner, developer]
repos:
  app:
    path: .
agents:
  planner: { model: haiku, effort: low }
  developer: { model: haiku, effort: low }
limits: { budgetUsd: 1 }
`
  );
  return ws;
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Waited {
  matched: string | null;
  report: TaskReport;
}

interface CheckArgs {
  name: string;
  ok: boolean;
  detail?: string | undefined;
}

async function main(): Promise<void> {
  const ws = workspace();
  const home = os.homedir();
  const version = `live-bg-${process.pid}`;
  const paths = daemonPaths({ home, workspace: ws, host: 'vscode', version });
  await prepareDirs(paths);
  // What a window would have given the engine: here nothing but Claude Code's path, and only when CLAUDE_PATH names it.
  fs.writeFileSync(paths.settings, JSON.stringify(process.env.CLAUDE_PATH ? { 'claudestrator.claudePath': process.env.CLAUDE_PATH } : {}));
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV, CLAUDESTRATOR_CLI_VERSION: version };
  delete env.CLAUDESTRATOR_AGENT;
  delete env.CLAUDECODE;
  console.log(`workspace: ${ws}\nengine: ${paths.dir}`);

  const cli = (args: string[]): Promise<Run> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: ws, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  const waited = (r: Run): Waited => {
    assert.equal(r.code, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout) as Waited;
  };

  const results: [string, boolean, string][] = [];
  const check = ({ name, ok, detail = '' }: CheckArgs): void => void results.push([name, ok, detail]);
  try {
    const started = waited(await cli(['start', 'Create greet.js exporting greet(name) that returns "Hello, <name>!". Keep it tiny.', '--wait', '--until', 'checkpoint', '--timeout', String(TIMEOUT_S), '--json']));
    const taskId = started.report.taskId;
    check({ name: 'a real planner, in the engine, reaches the plan question', ok: started.report.checkpoint?.id === 'approve-plan', detail: `${started.matched}: ${started.report.checkpoint?.id ?? started.report.status}` });
    const info = await readInfo(paths);
    check({ name: 'the engine runs on its own, after the command that started it ended', ok: Boolean(info && alive(info.pid)), detail: info ? `process ${info.pid}` : 'no engine.json' });

    assert.equal((await cli(['answer', taskId, 'approve'])).code, 0);
    const push = waited(await cli(['wait', taskId, '--until', 'checkpoint', '--timeout', String(TIMEOUT_S), '--json']));
    check({ name: 'a real developer works there, to the push question', ok: push.report.checkpoint?.id === 'confirm-push', detail: `${push.matched}: ${push.report.checkpoint?.id ?? push.report.status}` });

    // Kept here: nothing is pushed.
    const local = await cli(['answer', taskId, 'local']);
    check({ name: 'keeping it local needs no --yes', ok: local.code === 0, detail: local.stderr.trim() });
    const done = waited(await cli(['wait', taskId, '--until', 'done', '--timeout', '120', '--json']));
    check({ name: 'the task is done', ok: done.matched === 'done', detail: `${done.matched}: ${done.report.status}, ${done.report.phase}` });
    check({ name: 'what its agents cost is reported through the engine', ok: done.report.costUsd > 0, detail: `$${done.report.costUsd.toFixed(3)}` });
    const files = git(ws, 'log', '--all', '--name-only', '--format=');
    check({ name: 'greet.js was committed on the task branch', ok: /(^|\n)greet\.js(\n|$)/.test(files), detail: git(ws, 'branch', '--list') });
    const log = fs.readFileSync(paths.log, 'utf8');
    const errors = log.split('\n').filter((l) => / ERROR /.test(l));
    check({ name: "the engine's log has no error", ok: errors.length === 0, detail: errors.slice(0, 3).join(' | ') });

    assert.equal((await cli(['daemon', 'stop'])).code, 0);
    const deadline = Date.now() + 15000;
    while (info && alive(info.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    check({ name: 'daemon stop ends it', ok: !info || !alive(info.pid) });
  } finally {
    const info = await readInfo(paths).catch(() => null);
    if (info && alive(info.pid)) process.kill(info.pid, 'SIGKILL');
    // This run's engine folder only, in your ~/.claudestrator: its name has this run's version.
    if (path.basename(paths.dir).endsWith(version)) fs.rmSync(paths.dir, { recursive: true, force: true });
  }
  for (const [name, ok, detail] of results) console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` (${detail})` : ''}`);
  if (results.some(([, ok]) => !ok)) process.exitCode = 1;
}

main().catch((e: Error) => {
  console.error(e);
  process.exitCode = 1;
});
