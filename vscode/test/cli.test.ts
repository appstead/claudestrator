// `claudestrator` from a shell: what its arguments ask, how it prints, its launcher, and the real command line on the
// fake Claude CLI: a task started and waited for, answered, refused a push without --yes, and refused to an agent.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { parseArgs } from '../daemon/cli-args';
import { formatTranscriptLine } from '../daemon/cli-format';
import { installLauncher, launcherPath, launcherText, onPath, pluginLauncher, refreshLauncher } from '../src/cli-install';
import { alive, daemonPaths, prepareDirs, readInfo } from '../../core/src/daemon/discovery';
import { exportTask } from '../../core/src/handoff-export';
import { resolveLayout, workspaceLayout } from '../../core/src/state';
import { TaskService } from '../../core/src/store';
import { git, workspace } from '../../core/test/helpers/e2e';
import { BRANCH, commit, reposOf, task, taskFolder } from '../../core/test/helpers/handoff';

const CLI = path.join(__dirname, '..', 'daemon', 'cli.js');
const FAKE = path.join(__dirname, '..', '..', 'core', 'test', 'fixtures', 'fake-claude.js');
fs.chmodSync(FAKE, 0o755);
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

const HANDOFF_USAGE = 'handoff takes receive and the folder the archive was unpacked in, send and a task, settle or taken, a task and a handoff id, or offer and a task';

test('cli: the arguments say the command; a mistake in them is why, for exit code 2', () => {
  const ok = (argv: string[]) => {
    const p = parseArgs(argv);
    assert.ok(p.ok, JSON.stringify(p));
    return p;
  };
  assert.deepEqual(ok(['tasks', '--json']).command, { cmd: 'tasks', json: true });
  assert.deepEqual(ok(['start', 'Fix the login', '--repos', 'api,web', '--wait', '--until', 'checkpoint', '--until=done', '--timeout', '90']).command, { cmd: 'start', text: 'Fix the login', scenario: null, repos: ['api', 'web'], once: false, wait: true, until: ['checkpoint', 'done'], timeoutS: 90, json: false });
  assert.deepEqual(ok(['start', 'https://github.com/acme/api/pull/12', '--scenario', 'prowl-review-fix', '--once', '--json']).command, { cmd: 'start', text: 'https://github.com/acme/api/pull/12', scenario: 'prowl-review-fix', repos: [], once: true, wait: false, until: ['checkpoint', 'done', 'failed', 'stopped'], timeoutS: null, json: true }, 'a hook\'s start');
  assert.deepEqual(ok(['wait', 'T-1']).command, { cmd: 'wait', taskId: 'T-1', until: ['checkpoint', 'done', 'failed', 'stopped'], timeoutS: null, json: false }, 'anywhere, as long as it takes');
  assert.deepEqual(ok(['answer', 'T-1', 'change', '--feedback', 'Use the cache', '--workspace', '/w']), { ok: true, command: { cmd: 'answer', taskId: 'T-1', option: 'change', feedback: 'Use the cache', yes: false, json: false }, workspace: '/w' });
  assert.deepEqual(ok(['log', 'T-1', '--follow']).command, { cmd: 'log', taskId: 'T-1', follow: true, lines: 40 });
  assert.deepEqual(ok(['daemon', 'stop', '--when-idle']).command, { cmd: 'daemon', action: 'stop', whenIdle: true, json: false });
  assert.deepEqual(ok(['telegram', 'pair', '--json']), { ok: true, command: { cmd: 'telegram', action: 'pair', json: true }, workspace: null });
  assert.deepEqual(ok(['handoff', 'send', 'T-1', '--to', 'droplet', '--json']), { ok: true, command: { cmd: 'handoff', action: 'send', taskId: 'T-1', to: 'droplet', json: true }, workspace: null });
  assert.deepEqual(ok(['handoff', 'settle', 'T-1', 'a'.repeat(32)]), { ok: true, command: { cmd: 'handoff', action: 'settle', taskId: 'T-1', handoffId: 'a'.repeat(32), json: false }, workspace: null });
  assert.deepEqual(ok(['handoff', 'receive', '/tmp/archive', '--json', '--workspace', '/w']), { ok: true, command: { cmd: 'handoff', action: 'receive', folder: '/tmp/archive', json: true }, workspace: '/w' });
  assert.deepEqual(ok(['handoff', 'offer', 'T-1', '--tar']), { ok: true, command: { cmd: 'handoff', action: 'offer', taskId: 'T-1', to: null, tar: true, json: false }, workspace: null });
  assert.deepEqual(ok(['handoff', 'offer', 'T-1', '--to', 'laptop', '--json']), { ok: true, command: { cmd: 'handoff', action: 'offer', taskId: 'T-1', to: 'laptop', tar: false, json: true }, workspace: null });
  assert.deepEqual(ok(['handoff', 'taken', 'T-1', 'a'.repeat(32), '--refused', '--json']), { ok: true, command: { cmd: 'handoff', action: 'taken', taskId: 'T-1', handoffId: 'a'.repeat(32), refused: true, json: true }, workspace: null });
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
    [['handoff'], HANDOFF_USAGE],
    [['handoff', 'settle', 'T-1'], HANDOFF_USAGE],
    [['telegram'], 'telegram takes pair or status'],
    [['telegram', 'unpair'], 'telegram takes pair or status'],
    [['handoff', 'send', 'T-1'], 'handoff send needs --to <machine>'],
    [['handoff', 'receive', '/x', '--to', 'box'], '--to goes with handoff send or offer'],
    [['handoff', 'offer', 'T-1', '--to', 'box', '--tar'], '--to offers the task, --tar sends what is offered: one of them'],
    [['handoff', 'send', 'T-1', '--to', 'box', '--tar'], '--tar goes with handoff offer'],
    [['handoff', 'offer', 'T-1', '--refused'], '--refused goes with handoff taken'],
    [['handoff', 'taken', 'T-1'], HANDOFF_USAGE],
    [['handoff', 'ship', '/x'], HANDOFF_USAGE],
    [['handoff', 'receive'], HANDOFF_USAGE],
    [['handoff', 'receive', '/x', '--wait'], 'handoff takes no --wait'],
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

test("cli: a plugin's backend gets this build's command line, installed or not, off the PATH", { skip: process.platform === 'win32' && 'a .cmd launcher' }, async () => {
  const home = tmp('cs-cli-plugin-');
  const script = path.join(home, 'cli.js');
  fs.writeFileSync(script, 'console.log(JSON.stringify({ args: process.argv.slice(2), host: process.env.CLAUDESTRATOR_CLI_HOST }))');
  const args = { home, platform: process.platform, node: process.execPath, script, host: 'vscode' as const, version: '1.2.3', workspace: null };
  const file = await pluginLauncher(args);
  assert.equal(file, path.join(home, '.claudestrator', 'plugin-cli', 'claudestrator'));
  assert.ok(!fs.existsSync(launcherPath(args)), 'nothing is installed on the PATH');
  assert.deepEqual(JSON.parse(execFileSync(file, ['scenarios', '--json'], { encoding: 'utf8' })) as unknown, { args: ['scenarios', '--json'], host: 'vscode' });
  await pluginLauncher({ ...args, version: '1.2.4' });
  assert.match(fs.readFileSync(file, 'utf8'), /CLAUDESTRATOR_CLI_VERSION='1\.2\.4'/, 'another build rewrites it');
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
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV, HOME: home, FAKE_STATE: state, FAKE_LOG: path.join(state, 'calls.ndjson'), FAKE_REPOS: 'api', FAKE_DEV_FILES: JSON.stringify({ '.mcp.json': '{"mcpServers": {}}\n' }), CLAUDESTRATOR_CLI_VERSION: version };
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

    // Its developer wrote a file of the repo's settings: kept for the user, applied with their yes.
    const settingsQ = await cli(['wait', taskId, '--until', 'checkpoint', '--timeout', '60', '--json']);
    assert.equal((JSON.parse(settingsQ.stdout) as { report: { checkpoint: { id: string } } }).report.checkpoint.id, 'protected-changes', settingsQ.stderr);
    const apply = await cli(['answer', taskId, 'apply']);
    assert.equal(apply.code, 1);
    assert.match(apply.stderr, /apply at protected-changes writes an agent's changes to these files[\s\S]*--yes[\s\S]*api: \.mcp\.json/);
    const applied = await cli(['answer', taskId, 'apply', '--yes']);
    assert.equal(applied.code, 0, applied.stderr);

    const pushQ = await cli(['wait', taskId, '--until', 'checkpoint', '--timeout', '60', '--json']);
    assert.equal((JSON.parse(pushQ.stdout) as { report: { checkpoint: { id: string } } }).report.checkpoint.id, 'confirm-push', pushQ.stderr);

    const push = await cli(['answer', taskId, 'push']);
    assert.equal(push.code, 1);
    assert.match(push.stderr, /push at confirm-push sends this out[\s\S]*--yes/);
    assert.equal((JSON.parse((await cli(['status', taskId, '--json'])).stdout) as { checkpoint: { id: string } }).checkpoint.id, 'confirm-push', 'still asked');
    // There is no remote to push to: the yes reached the engine, which tried.
    const yes = await cli(['answer', taskId, 'push', '--yes']);
    assert.equal(yes.code, 0, yes.stderr);
    const tried = await cli(['wait', taskId, '--timeout', '60', '--json']);
    assert.notEqual((JSON.parse(tried.stdout) as { report: { checkpoint: { id: string } | null } }).report.checkpoint?.id, 'confirm-push', tried.stdout);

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

test('cli: handoff receive takes in a task another machine handed over, says again that it did, and refuses one it cannot take', async () => {
  const home = tmp('cs-cli-home-');
  const bin = tmp('cs-cli-bin-');
  fs.symlinkSync(FAKE, path.join(bin, 'claude'));
  const config = 'pipeline: [planner, developer]\nrepos:\n  api: {}\n';
  // The laptop and the droplet: each a workspace with a clone of api at main; the task's branch only on the laptop.
  const src = workspace(['api'], config);
  const dst = tmp('cs-cli-dst-');
  git(dst, 'clone', '-q', path.join(src, 'api'), 'api');
  fs.mkdirSync(path.join(dst, '.claudestrator'));
  fs.writeFileSync(path.join(dst, '.claudestrator', 'config.yaml'), config);
  const srcApi = path.join(src, 'api');
  git(srcApi, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(srcApi, 'bets.txt'), 'cap\n');
  git(srcApi, 'add', '.');
  commit(srcApi, 'cap bets');
  const state = task();
  const archive = path.join(tmp('cs-cli-archive-'), 'archive');
  const made = await exportTask({ state, repos: reposOf(src, state), tasks: taskFolder(src).tasks, layout: workspaceLayout(src), workspace: src, machine: 'laptop', handoffId: 'c'.repeat(32), out: archive });
  assert.ok(made.ok, JSON.stringify(made));

  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, CLAUDESTRATOR_CLI_VERSION: `cli-test-${process.pid}` };
  delete env.CLAUDESTRATOR_AGENT;
  const cli = (args: string[]): Run => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  const first = cli(['handoff', 'receive', archive, '--workspace', dst, '--json']);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { ok: true, taskId: 'T-1', handoffId: 'c'.repeat(32), already: false });
  assert.equal(git(path.join(dst, 'api'), 'rev-parse', BRANCH), git(srcApi, 'rev-parse', BRANCH), 'the branch is there');
  const layout = await resolveLayout({ workspace: dst, home });
  const got = await new TaskService({ layout }).current('T-1');
  assert.deepEqual([got?.status, got?.pathMoves?.length], ['stopped', 2], 'the task, stopped, with where it came from');

  const again = cli(['handoff', 'receive', archive, '--workspace', dst]);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^T-1 was received already; resume it to go on: claudestrator resume T-1/);

  // A droplet whose api is another repository does not have the commit the branch starts from.
  const other = tmp('cs-cli-other-');
  fs.mkdirSync(path.join(other, 'api'));
  git(path.join(other, 'api'), 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(other, 'api', 'README.md'), 'another\n');
  git(path.join(other, 'api'), 'add', '.');
  commit(path.join(other, 'api'), 'other init');
  fs.mkdirSync(path.join(other, '.claudestrator'));
  fs.writeFileSync(path.join(other, '.claudestrator', 'config.yaml'), config);
  const refused = cli(['handoff', 'receive', archive, '--workspace', other]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /claudestrator: api in .* does not have commit [0-9a-f]{10}/);
  assert.equal(git(path.join(other, 'api'), 'branch', '--list', BRANCH), '');

  // Claude Code there but signed out: said, and nothing is received.
  const signedOut = spawnSync(process.execPath, [CLI, 'handoff', 'receive', archive, '--workspace', other, '--json'], { cwd: home, env: { ...env, FAKE_LOGGED_OUT: '1' }, encoding: 'utf8' });
  assert.equal(signedOut.status, 1);
  assert.ok(JSON.parse(signedOut.stdout).blocks.some((b: { code: string }) => b.code === 'claude_signed_out'));

  // The sender that lost the link asks: it came in here, and it did not come in on the machine that has none.
  assert.deepEqual(JSON.parse(cli(['handoff', 'settle', 'T-1', 'c'.repeat(32), '--workspace', dst, '--json']).stdout), { received: true });
  const late = cli(['handoff', 'settle', 'T-1', 'e'.repeat(32), '--workspace', other, '--json']);
  assert.deepEqual([late.code, JSON.parse(late.stdout)], [0, { received: false }]);
  assert.equal(cli(['handoff', 'settle', 'T-1', 'x', '--workspace', other]).code, 1, 'a handoff id that is none is refused');
});

test('cli: telegram pair makes a code for the bot of the environment, and status says whom it answers', () => {
  const home = tmp('cs-cli-tg-');
  fs.mkdirSync(path.join(home, '.claudestrator'));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.TELEGRAM_BOT_TOKEN;
  const cli = (args: string[], extra: NodeJS.ProcessEnv = {}): Run => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: home, env: { ...env, ...extra }, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const none = cli(['telegram', 'pair']);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /TELEGRAM_BOT_TOKEN=<token from @BotFather> in .*\.claudestrator.env/);

  // The token is in the env file of the machine, as a droplet has it.
  fs.writeFileSync(path.join(home, '.claudestrator', 'env'), 'TELEGRAM_BOT_TOKEN=123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0\n', { mode: 0o600 });
  const pair = cli(['telegram', 'pair', '--json']);
  assert.equal(pair.code, 0, pair.stderr);
  const made = JSON.parse(pair.stdout) as { code: string; expiresAt: number };
  assert.match(made.code, /^\d{6}$/);
  assert.equal((fs.statSync(path.join(home, '.claudestrator', 'telegram.json')).mode & 0o777), 0o600);
  assert.equal(JSON.parse(cli(['telegram', 'status', '--json']).stdout).pendingCode, true);

  fs.writeFileSync(path.join(home, '.claudestrator', 'telegram.json'), JSON.stringify({ paired: { botId: 123456789, userId: 42, chatId: 42, name: 'Ada' }, pending: null, news: ['needsYou'] }));
  assert.equal(JSON.parse(cli(['telegram', 'status', '--json']).stdout).paired, 'Ada');

  assert.equal(cli(['telegram', 'pair']).code, 0);
  const anew = JSON.parse(fs.readFileSync(path.join(home, '.claudestrator', 'telegram.json'), 'utf8')) as { paired: unknown; news?: string[] };
  assert.deepEqual([anew.paired, anew.news], [null, ['needsYou']], 'another phone, told of what you chose before');
});

test('cli: handoff offer --to has the engine stop the task and offer it; the list says to whom, it runs nowhere meanwhile, and a refusal keeps it here', { skip: process.platform === 'win32' && 'named pipes; checked by hand' }, async () => {
  const home = tmp('cs-cli-offer-home-');
  const state = tmp('cs-cli-offer-fake-');
  const ws = tmp('cs-cli-offer-ws-');
  const repo = path.join(ws, 'api');
  fs.mkdirSync(repo);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, env: { ...process.env, ...GIT_ENV }, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# api\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'pipeline: [planner, developer]\nrepos:\n  api: {}\n');
  const version = `cli-offer-${process.pid}`;
  const paths = daemonPaths({ home, workspace: ws, host: 'vscode', version });
  await prepareDirs(paths);
  fs.writeFileSync(paths.settings, JSON.stringify({ 'claudestrator.claudePath': FAKE }));
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV, HOME: home, FAKE_STATE: state, FAKE_LOG: path.join(state, 'calls.ndjson'), FAKE_REPOS: 'api', CLAUDESTRATOR_CLI_VERSION: version };
  delete env.CLAUDESTRATOR_AGENT;
  const cli = (args: string[]): Promise<Run> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  try {
    const started = await cli(['start', 'Plan the feature', '--wait', '--until', 'checkpoint', '--json']);
    assert.equal(started.code, 0, started.stderr);
    const taskId = (JSON.parse(started.stdout) as { report: { taskId: string } }).report.taskId;

    const offered = await cli(['handoff', 'offer', taskId, '--to', 'laptop', '--json']);
    assert.equal(offered.code, 0, offered.stderr);
    const offer = (JSON.parse(offered.stdout) as { offer: { to: string; handoffId: string; goesOn: boolean } }).offer;
    assert.deepEqual([offer.to, offer.goesOn], ['laptop', true], 'it waited at a question: it goes on there, and asks it again');
    const listed = JSON.parse((await cli(['tasks', '--json'])).stdout) as { taskId: string; offeredTo?: string; state: string }[];
    assert.deepEqual(listed.map((t) => [t.taskId, t.offeredTo, t.state]), [[taskId, 'laptop', 'stopped']]);
    assert.deepEqual(JSON.parse((await cli(['handoff', 'offer', taskId, '--json'])).stdout), { offer }, 'what it offers, read again');
    assert.equal((await cli(['handoff', 'offer', taskId, '--to', 'laptop', '--json'])).code, 0, 'the same offer, made again');
    const other = await cli(['handoff', 'offer', taskId, '--to', 'thinkpad', '--json']);
    assert.equal(other.code, 1);
    assert.match(other.stderr, /not settled yet/);
    const resumed = await cli(['resume', taskId]);
    assert.equal(resumed.code, 1, 'nothing runs it here while it is offered');

    const refused = await cli(['handoff', 'taken', taskId, offer.handoffId, '--refused', '--json']);
    assert.equal(refused.code, 0, refused.stderr);
    assert.deepEqual(JSON.parse((await cli(['handoff', 'offer', taskId, '--json'])).stdout), { offer: null });
    assert.equal((await cli(['resume', taskId])).code, 0, 'refused there, it goes on here');
  } finally {
    const info = await readInfo(paths).catch(() => null);
    if (info) process.kill(info.pid, 'SIGKILL');
  }
});
