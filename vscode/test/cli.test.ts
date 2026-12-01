// `claudestrator` from a shell: what its arguments ask, how it prints, its launcher, and the real command line on the
// fake Claude CLI: a task started and waited for, answered, refused a push without --yes, and refused to an agent.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { parseArgs } from '../daemon/cli-args';
import { formatTranscriptLine } from '../daemon/cli-format';
import { installLauncher, launcherPath, launcherText, onPath, refreshLauncher } from '../src/cli-install';
import { alive, daemonPaths, prepareDirs, readInfo } from '../../core/src/daemon/discovery';

const CLI = path.join(__dirname, '..', 'daemon', 'cli.js');
const FAKE = path.join(__dirname, '..', '..', 'core', 'test', 'fixtures', 'fake-claude.js');
fs.chmodSync(FAKE, 0o755);
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

test('cli: the arguments say the command; a mistake in them is why, for exit code 2', () => {
  const ok = (argv: string[]) => {
    const p = parseArgs(argv);
    assert.ok(p.ok, JSON.stringify(p));
    return p;
  };
  assert.deepEqual(ok(['tasks', '--json']).command, { cmd: 'tasks', json: true });
  assert.deepEqual(ok(['start', 'Fix the login', '--repos', 'api,web', '--wait', '--until', 'checkpoint', '--until=done', '--timeout', '90']).command, { cmd: 'start', text: 'Fix the login', scenario: null, repos: ['api', 'web'], wait: true, until: ['checkpoint', 'done'], timeoutS: 90, json: false });
  assert.deepEqual(ok(['wait', 'T-1']).command, { cmd: 'wait', taskId: 'T-1', until: ['checkpoint', 'done', 'failed', 'stopped'], timeoutS: null, json: false }, 'anywhere, as long as it takes');
  assert.deepEqual(ok(['answer', 'T-1', 'change', '--feedback', 'Use the cache', '--workspace', '/w']), { ok: true, command: { cmd: 'answer', taskId: 'T-1', option: 'change', feedback: 'Use the cache', yes: false, json: false }, workspace: '/w' });
  assert.deepEqual(ok(['log', 'T-1', '--follow']).command, { cmd: 'log', taskId: 'T-1', follow: true, lines: 40 });
  assert.deepEqual(ok(['daemon', 'stop', '--when-idle']).command, { cmd: 'daemon', action: 'stop', whenIdle: true, json: false });
  assert.deepEqual(ok([]).command, { cmd: 'help' });
  assert.deepEqual(ok(['--skill']).command, { cmd: 'skill' });
  for (const [argv, error] of [
    [['launch'], 'unknown command launch'],
    [['start'], "start takes the task's text, in quotes"],
    [['start', 'x', '--until', 'done'], '--until and --timeout go with --wait'],
    [['wait', 'T-1', '--until', 'merged'], '--until merged: one of checkpoint, done, failed, stopped'],
    [['wait', 'T-1', '--timeout', 'soon'], '--timeout soon: a number of seconds'],
    [['answer', 'T-1'], 'answer takes a task id and an option'],
    [['tasks', '--yes'], 'tasks takes no --yes'],
    [['status', 'T-1', '--force'], 'unknown option --force'],
    [['start', 'x', '--scenario'], '--scenario needs a value'],
    [['daemon', 'restart'], 'daemon takes status, stop or ensure'],
    [['daemon', 'status', '--print'], '--print goes with daemon ensure'],
  ] as const) {
    assert.deepEqual(parseArgs(argv), { ok: false, error }, argv.join(' '));
  }
});

test("cli: a transcript reads as the agent's words, its tool calls, refusals and checks", () => {
  assert.equal(formatTranscriptLine(JSON.stringify({ type: 'tool_use', id: '1', name: 'Bash', input: { command: 'npm test' } })), '> Bash npm test');
  assert.equal(formatTranscriptLine(JSON.stringify({ type: 'text', text: 'Done.\n' })), 'Done.');
  assert.equal(formatTranscriptLine(JSON.stringify({ type: 'blocked', tool: 'Bash', reason: 'pushes are for humans' })), '  blocked Bash: pushes are for humans');
  assert.equal(formatTranscriptLine(JSON.stringify({ type: 'tool_result', id: '1', isError: false, text: 'ok' })), null);
  assert.equal(formatTranscriptLine('{broken'), null);
});

test('cli: the launcher runs this build with its Node, passes the arguments as they are, and is rewritten only when it is ours', { skip: process.platform === 'win32' && 'a .cmd launcher' }, async () => {
  const home = tmp('cs-cli-home-');
  const script = path.join(home, "it's.js");
  fs.writeFileSync(script, 'console.log(JSON.stringify({ args: process.argv.slice(2), host: process.env.CLAUDESTRATOR_CLI_HOST, version: process.env.CLAUDESTRATOR_CLI_VERSION }))');
  const args = { home, platform: process.platform, node: process.execPath, script, host: 'vscode' as const, version: '1.2.3', workspace: null };
  assert.equal(launcherPath(args), path.join(home, '.local', 'bin', 'claudestrator'));
  assert.equal(await refreshLauncher(args), false, 'none installed: nothing to refresh');
  const { file } = await installLauncher(args);
  assert.equal(fs.statSync(file).mode & 0o111, 0o111);
  const ran = JSON.parse(execFileSync(file, ['start', "it's a 'quoted' $HOME"], { encoding: 'utf8' })) as unknown;
  assert.deepEqual(ran, { args: ['start', "it's a 'quoted' $HOME"], host: 'vscode', version: '1.2.3' });
  assert.equal(await refreshLauncher({ ...args, version: '1.2.4' }), true, 'an update rewrites it');
  assert.match(fs.readFileSync(file, 'utf8'), /CLAUDESTRATOR_CLI_VERSION='1\.2\.4'/);
  await installLauncher({ ...args, host: 'jetbrains' });
  assert.equal(await refreshLauncher(args), false, "one installed from the JetBrains IDE stays its own");
  await installLauncher(args);
  fs.writeFileSync(file, '#!/bin/sh\necho mine\n');
  assert.equal(await refreshLauncher(args), false, 'one you wrote stays');
  await assert.rejects(installLauncher(args), /Claudestrator did not write it/);
  assert.match(launcherText({ ...args, platform: 'win32', node: 'C:\\Code\\Code.exe', script: 'C:\\x\\cli.js' }), /"C:\\Code\\Code\.exe" "C:\\x\\cli\.js" %\*/);
  assert.match(launcherText({ ...args, host: 'desktop', workspace: "/Users/me/Claude's strator" }), /CLAUDESTRATOR_CLI_HOST=desktop CLAUDESTRATOR_CLI_VERSION='1\.2\.3' CLAUDESTRATOR_CLI_WORKSPACE='\/Users\/me\/Claude'\\''s strator' /, "the desktop app's directory, for where none is found");
  assert.equal(onPath({ dir: '/home/u/.local/bin', PATH: '/usr/bin:/home/u/.local/bin/', platform: 'linux' }), true);
  assert.equal(onPath({ dir: '/home/u/.local/bin', PATH: '/usr/bin', platform: 'linux' }), false);
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

test('cli: a task started and waited for at its plan, answered, followed to its push, which needs --yes; an agent gets nothing', { skip: process.platform === 'win32' && 'named pipes; checked by hand' }, async () => {
  const home = tmp('cs-cli-e2e-home-');
  const state = tmp('cs-cli-e2e-fake-');
  const ws = tmp('cs-cli-e2e-ws-');
  const repo = path.join(ws, 'api');
  fs.mkdirSync(repo);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, env: { ...process.env, ...GIT_ENV }, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# api\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'pipeline: [planner, developer]\nrepos:\n  api: {}\n');
  const version = `cli-test-${process.pid}`;
  // The settings a window gave the engine before: here, the fake Claude CLI.
  const paths = daemonPaths({ home, workspace: ws, host: 'vscode', version });
  await prepareDirs(paths);
  fs.writeFileSync(paths.settings, JSON.stringify({ 'claudestrator.claudePath': FAKE }));
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV, HOME: home, FAKE_STATE: state, FAKE_LOG: path.join(state, 'calls.ndjson'), FAKE_REPOS: 'api', CLAUDESTRATOR_CLI_VERSION: version };
  delete env.CLAUDESTRATOR_AGENT;
  const cli = (args: string[], extra: NodeJS.ProcessEnv = {}): Promise<Run> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: { ...env, ...extra } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  try {
    assert.equal((await cli(['start'])).code, 2, 'a mistake in the arguments');
    const skill = await cli(['--skill']);
    assert.match(skill.stdout, /^---\nname: claudestrator-cli\n/, 'its skill, for a session to read');
    const agent = await cli(['tasks'], { CLAUDESTRATOR_AGENT: '1' });
    assert.equal(agent.code, 1);
    assert.match(agent.stderr, /an agent of a Claudestrator task cannot drive Claudestrator/);
    assert.equal(await readInfo(paths), null, 'and nothing was started for it');
    const desktop = await cli(['tasks'], { CLAUDESTRATOR_CLI_HOST: 'desktop' });
    assert.equal(desktop.code, 1);
    assert.match(desktop.stderr, /Claudestrator \(the desktop app\) is not open on .*: open it, then try again/, 'its engine is the app: none is started');

    const started = await cli(['start', 'Plan the feature', '--wait', '--until', 'checkpoint', '--json']);
    assert.equal(started.code, 0, started.stderr);
    const waited = JSON.parse(started.stdout) as { matched: string; report: { taskId: string; checkpoint: { id: string } } };
    assert.equal(waited.matched, 'checkpoint');
    assert.equal(waited.report.checkpoint.id, 'approve-plan');
    const taskId = waited.report.taskId;

    const status = await cli(['status', taskId]);
    assert.match(status.stdout, /waits for your answer \(approve-plan\): approve \| /);
    assert.equal((await cli(['answer', taskId, 'approve'])).code, 0);
    const pushQ = await cli(['wait', taskId, '--until', 'checkpoint', '--timeout', '60', '--json']);
    assert.equal((JSON.parse(pushQ.stdout) as { report: { checkpoint: { id: string } } }).report.checkpoint.id, 'confirm-push', pushQ.stderr);

    const push = await cli(['answer', taskId, 'push']);
    assert.equal(push.code, 1);
    assert.match(push.stderr, /push at confirm-push sends this out[\s\S]*--yes/);
    assert.equal((JSON.parse((await cli(['status', taskId, '--json'])).stdout) as { checkpoint: { id: string } }).checkpoint.id, 'confirm-push', 'still asked');

    const late = await cli(['wait', taskId, '--until', 'done', '--timeout', '0.3']);
    assert.equal(late.code, 1);
    assert.match(late.stderr, /is not at done after 0\.3 s; it may still get there/);
    assert.match((await cli(['log', taskId])).stdout, /^== \d{4}-developer/m);
    assert.deepEqual((JSON.parse((await cli(['tasks', '--json'])).stdout) as { taskId: string }[]).map((t) => t.taskId), [taskId]);
    const elsewhere = execFileSync(process.execPath, [CLI, 'tasks', '--json'], { cwd: home, env: { ...env, CLAUDESTRATOR_CLI_WORKSPACE: ws }, encoding: 'utf8' });
    assert.deepEqual((JSON.parse(elsewhere) as { taskId: string }[]).map((t) => t.taskId), [taskId], 'from a folder with no config: the one its launcher names');

    const info = (await readInfo(paths))!;
    assert.match((await cli(['daemon', 'status'])).stdout, new RegExp(`process ${info.pid}`));
    const reach = JSON.parse((await cli(['daemon', 'ensure', '--print'])).stdout) as { socket: string; token: string; pid: number };
    assert.deepEqual([reach.socket, reach.pid, reach.token], [info.socket, info.pid, fs.readFileSync(paths.token, 'utf8')], 'how the desktop reaches it over ssh');
    assert.equal((await cli(['daemon', 'stop'])).code, 0);
    const until = Date.now() + 10000;
    while (alive(info.pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(info.pid), false, 'stopped');
  } finally {
    const info = await readInfo(paths).catch(() => null);
    if (info) process.kill(info.pid, 'SIGKILL');
  }
});
