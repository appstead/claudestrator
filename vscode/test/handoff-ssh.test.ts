// A task handed to a machine over ssh, end to end: the laptop sends through a fake `ssh` that runs the command here,
// the droplet is a second workspace whose `claudestrator` is the real CLI, and a host ssh cannot reach is a dropped link.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { sendTask } from '../../core/src/handoff-send';
import { sshPipe, sshReceiver } from '../../core/src/handoff-ssh';
import { sshProcess, type MachineConfig } from '../../core/src/machines';
import { resolveLayout, workspaceLayout } from '../../core/src/state';
import { TaskService } from '../../core/src/store';
import { git, workspace } from '../../core/test/helpers/e2e';
import { BRANCH, commit, plannedJournal, reposOf, task, taskFolder } from '../../core/test/helpers/handoff';

const CLI = path.join(__dirname, '..', 'daemon', 'cli.js');
const FAKE = path.join(__dirname, '..', '..', 'core', 'test', 'fixtures', 'fake-claude.js');
fs.chmodSync(FAKE, 0o755);
const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const CONFIG = 'pipeline: [planner, developer]\nrepos:\n  api: {}\n';

/** ssh as OpenSSH is called: the command after the host runs here, with the stdin it was given. */
const FAKE_SSH = `#!${process.execPath}
const args = process.argv.slice(2);
const host = args[args.indexOf('--') + 1];
const command = args.slice(args.indexOf('--') + 2).join(' ');
if (host !== 'box') { console.error('ssh: Could not resolve hostname ' + host); process.exit(255); }
require('child_process').spawn('sh', ['-c', command], { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1));
`;

interface Scene {
  src: string;
  dst: string;
  store: TaskService;
  machine: MachineConfig;
  send: (to: MachineConfig) => ReturnType<typeof sendTask>;
}

async function scene({ dst: how }: { dst: 'clone' | 'unrelated' }): Promise<Scene> {
  const home = tmp('cs-hs-home-');
  const bin = tmp('cs-hs-bin-');
  fs.writeFileSync(path.join(bin, 'ssh'), FAKE_SSH, { mode: 0o755 });
  fs.symlinkSync(FAKE, path.join(bin, 'claude'));
  const cli = path.join(bin, 'claudestrator');
  fs.writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
  Object.assign(process.env, GIT_ENV, { HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CLAUDESTRATOR_CLI_VERSION: `hs-test-${process.pid}` });
  delete process.env.CLAUDESTRATOR_AGENT;

  const src = workspace(['api'], CONFIG);
  const dst = tmp('cs-hs-dst-');
  if (how === 'clone') {
    git(dst, 'clone', '-q', path.join(src, 'api'), 'api');
  } else {
    fs.mkdirSync(path.join(dst, 'api'));
    git(path.join(dst, 'api'), 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dst, 'api', 'README.md'), 'another\n');
    git(path.join(dst, 'api'), 'add', '.');
    commit(path.join(dst, 'api'), 'other init');
  }
  fs.mkdirSync(path.join(dst, '.claudestrator'));
  fs.writeFileSync(path.join(dst, '.claudestrator', 'config.yaml'), CONFIG);
  const srcApi = path.join(src, 'api');
  git(srcApi, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(srcApi, 'bets.txt'), 'cap\n');
  git(srcApi, 'add', '.');
  commit(srcApi, 'cap bets');
  const { dir } = taskFolder(src);
  fs.rmSync(path.join(dir, '.lock'));
  fs.rmSync(path.join(dir, 'run.lease'));
  fs.writeFileSync(path.join(dir, 'events.ndjson'), plannedJournal());

  const store = new TaskService({ layout: workspaceLayout(src) });
  const state = task();
  const machine: MachineConfig = { name: 'droplet', ssh: 'box', workspace: dst, cli };
  const send = (to: MachineConfig) =>
    sendTask({ taskId: 'T-1', store, repos: reposOf(src, state), layout: workspaceLayout(src), workspace: src, machine: 'laptop', to: to.name, receiver: sshReceiver({ machine: to, ssh: sshProcess(), pipe: sshPipe() }) });
  return { src, dst, store, machine, send };
}

test('handoff over ssh: the task goes to the other machine, and this one says it is there', async () => {
  const s = await scene({ dst: 'clone' });
  const r = await s.send(s.machine);
  assert.equal(r.status, 'handed_off', JSON.stringify(r));
  assert.equal((await s.store.current('T-1'))?.handedOff?.to, 'droplet');
  const there = await new TaskService({ layout: await resolveLayout({ workspace: s.dst }) }).current('T-1');
  assert.deepEqual([there?.status, there?.handedOff], ['stopped', undefined]);
  assert.equal(git(path.join(s.dst, 'api'), 'rev-parse', BRANCH), git(path.join(s.src, 'api'), 'rev-parse', BRANCH));
});

test('handoff over ssh: a machine that cannot take the task says why, and the task stays here', async () => {
  const s = await scene({ dst: 'unrelated' });
  const r = await s.send(s.machine);
  assert.ok(r.status === 'refused' && r.blocks[0]!.code === 'base_missing', JSON.stringify(r));
  assert.equal((await s.store.current('T-1'))?.handedOff, undefined);
  assert.equal(fs.existsSync(path.join(s.store.dir('T-1'), 'handoff.intent')), false);
});

test('handoff over ssh: a machine that cannot be reached leaves the handoff pending, not given up', async () => {
  const s = await scene({ dst: 'clone' });
  const r = await s.send({ ...s.machine, ssh: 'nowhere' });
  assert.equal(r.status, 'pending', JSON.stringify(r));
  assert.match(r.status === 'pending' ? r.reason : '', /Could not resolve hostname/);
  assert.equal(fs.existsSync(path.join(s.store.dir('T-1'), 'handoff.intent')), true);
  assert.equal((await s.store.current('T-1'))?.handedOff, undefined);
});
