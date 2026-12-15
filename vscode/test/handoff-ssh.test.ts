// A task handed to a machine over ssh, end to end: the laptop sends through a fake `ssh` that runs the command here,
// the droplet is a second workspace whose `claudestrator` is the real CLI, and a host ssh cannot reach is a dropped link.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { handOverTask } from '../../core/src/handoff-task';
import { offerTask } from '../../core/src/handoff-offer';
import { sshOfferLink, takeOffer } from '../../core/src/handoff-take';
import { importTask } from '../../core/src/handoff-import';
import { sshPipe, sshReceiver } from '../../core/src/handoff-ssh';
import { sshProcess, type MachineConfig } from '../../core/src/machines';
import { resolveLayout, workspaceLayout } from '../../core/src/state';
import { TaskService } from '../../core/src/store';
import { git, workspace } from '../../core/test/helpers/e2e';
import { BRANCH, commit, plannedJournal, reposOf, taskFolder } from '../../core/test/helpers/handoff';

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
  send: (to: MachineConfig) => ReturnType<typeof handOverTask>;
  home: string;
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
  const machine: MachineConfig = { name: 'droplet', ssh: 'box', workspace: dst, cli };
  const send = (to: MachineConfig) =>
    handOverTask({ taskId: 'T-1', store, config: { repos: {}, baseBranch: 'main' }, layout: workspaceLayout(src), workspace: src, machine: 'laptop', to: to.name, receiver: sshReceiver({ machine: to, ssh: sshProcess(), pipe: sshPipe() }) });
  return { src, dst, store, machine, send, home };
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

test('handoff over ssh: the command line hands a task to a machine of machines.yaml, and says what stands in the way', async () => {
  const s = await scene({ dst: 'clone' });
  fs.mkdirSync(path.join(s.home, '.claudestrator'), { recursive: true });
  fs.writeFileSync(path.join(s.home, '.claudestrator', 'machines.yaml'), `machines:\n  - { name: droplet, ssh: box, workspace: ${s.machine.workspace}, cli: ${s.machine.cli} }\n`);
  const cli = (args: string[]) => spawnSync(process.execPath, [CLI, ...args, '--workspace', s.src], { cwd: s.home, env: process.env, encoding: 'utf8' });

  const unknown = cli(['handoff', 'send', 'T-1', '--to', 'nowhere']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /has no machine named nowhere \(it has: droplet\)/);

  const sent = cli(['handoff', 'send', 'T-1', '--to', 'droplet', '--json']);
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(JSON.parse(sent.stdout).status, 'handed_off');
  assert.equal((await s.store.current('T-1'))?.handedOff?.to, 'droplet');
  assert.equal(git(path.join(s.dst, 'api'), 'rev-parse', BRANCH), git(path.join(s.src, 'api'), 'rev-parse', BRANCH));

  const again = cli(['handoff', 'send', 'T-1', '--to', 'droplet']);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /was handed to droplet already/);
});

test('handoff over ssh: a task handed to the droplet comes back with the work done there, by the droplet\'s own command line', async () => {
  const s = await scene({ dst: 'clone' });
  // Both machines are this one process's, so they share one home (the layout of the state follows it): its machines.yaml
  // names the other for each side, and each side's command line asks for its own workspace.
  fs.mkdirSync(path.join(s.home, '.claudestrator'), { recursive: true });
  fs.writeFileSync(path.join(s.home, '.claudestrator', 'machines.yaml'), `machines:\n  - { name: droplet, ssh: box, workspace: ${s.dst}, cli: ${s.machine.cli} }\n  - { name: laptop, ssh: box, workspace: ${s.src}, cli: ${s.machine.cli} }\n`);
  const cli = (workspaceDir: string, args: string[]) => spawnSync(process.execPath, [CLI, ...args, '--workspace', workspaceDir], { cwd: s.home, env: process.env, encoding: 'utf8' });

  // There.
  const there = cli(s.src, ['handoff', 'send', 'T-1', '--to', 'droplet', '--json']);
  assert.equal(there.status, 0, there.stderr);
  assert.equal(JSON.parse(there.stdout).status, 'handed_off');
  assert.equal((await s.store.current('T-1'))?.handedOff?.to, 'droplet');

  // The droplet works on: one more commit on the task's branch.
  const dstApi = path.join(s.dst, 'api');
  git(dstApi, 'checkout', '-q', BRANCH);
  fs.writeFileSync(path.join(dstApi, 'more.txt'), 'done on the droplet\n');
  git(dstApi, 'add', '.');
  commit(dstApi, 'more');

  // The branch is still checked out on the laptop, where it would move under the work: it says so, and the task stays on the droplet.
  const laptopApi = path.join(s.src, 'api');
  const refused = cli(s.dst, ['handoff', 'send', 'T-1', '--to', 'laptop', '--json']);
  assert.equal(refused.status, 1, refused.stderr + refused.stdout);
  assert.match(refused.stdout + refused.stderr, /branch_checked_out|checked out here/);
  assert.equal((await new TaskService({ layout: await resolveLayout({ workspace: s.dst }) }).current('T-1'))?.handedOff, undefined);
  assert.equal(git(laptopApi, 'rev-parse', BRANCH), git(dstApi, 'rev-parse', `${BRANCH}~1`), 'and the branch did not move');

  // Switched away, as it says: the droplet hands it back.
  git(laptopApi, 'switch', '-q', 'main');
  const back = cli(s.dst, ['handoff', 'send', 'T-1', '--to', 'laptop', '--json']);
  assert.equal(back.status, 0, back.stderr + back.stdout);
  assert.equal(JSON.parse(back.stdout).status, 'handed_off');

  // Back: the laptop's again, with the droplet's commit, and the droplet's is the one that says it is handed away.
  const mine = await s.store.current('T-1');
  assert.deepEqual([mine?.status, mine?.handedOff], ['stopped', undefined]);
  assert.equal(git(path.join(s.src, 'api'), 'rev-parse', BRANCH), git(dstApi, 'rev-parse', BRANCH));
  assert.equal(git(path.join(s.src, 'api'), 'show', `${BRANCH}:more.txt`), 'done on the droplet');
  const theirs = await new TaskService({ layout: await resolveLayout({ workspace: s.dst }) }).current('T-1');
  assert.equal(theirs?.handedOff?.to, 'laptop');
});

test('handoff over ssh: a task on the droplet is offered back to the laptop, which fetches it over its own link and takes it in; the droplet learns it went', async () => {
  const s = await scene({ dst: 'clone' });
  assert.equal((await s.send(s.machine)).status, 'handed_off');
  const thereLayout = await resolveLayout({ workspace: s.dst });
  const there = new TaskService({ layout: thereLayout });
  assert.equal((await there.current('T-1'))?.cameFrom, 'laptop', 'the droplet knows where it came from');
  const offered = await offerTask({ taskId: 'T-1', store: there, repos: reposOf(s.dst, (await there.current('T-1'))!), layout: thereLayout, workspace: s.dst, machine: 'droplet', to: 'laptop', goesOn: false });
  assert.equal(offered.status, 'offered', JSON.stringify(offered));

  const hereLayout = workspaceLayout(s.src);
  const link = sshOfferLink({ machine: s.machine, ssh: sshProcess() });
  const receive = (archive: string) => importTask({ archive, layout: hereLayout, workspace: s.src, here: { config: { agents: { planner: {}, developer: {} }, repos: {}, baseBranch: 'main' } as never, claude: true } });
  const r = await takeOffer({ taskId: 'T-1', link, me: 'laptop', layout: hereLayout, receive });
  assert.deepEqual(r, { status: 'taken', taskId: 'T-1', goesOn: false });
  const back = await new TaskService({ layout: hereLayout }).current('T-1');
  assert.deepEqual([back?.status, back?.handedOff, back?.cameFrom], ['stopped', undefined, 'droplet']);
  assert.equal((await new TaskService({ layout: thereLayout }).current('T-1'))?.handedOff?.to, 'laptop');
  assert.equal(await link.offer('T-1'), null, 'nothing left offered there');
  await assert.rejects(sshOfferLink({ machine: { ...s.machine, ssh: 'nowhere' }, ssh: sshProcess() }).offer('T-1'), /droplet did not say what it offers \(ssh 255\): ssh: Could not resolve hostname nowhere/);
});

test('handoff over ssh: a task offered back from a droplet that never had one of its repos goes back all the same, its branch as the laptop kept it', async () => {
  const s = await scene({ dst: 'clone' });
  assert.equal((await s.send(s.machine)).status, 'handed_off');
  fs.rmSync(path.join(s.dst, 'api'), { recursive: true });
  const thereLayout = await resolveLayout({ workspace: s.dst });
  const there = new TaskService({ layout: thereLayout });
  const state = (await there.current('T-1'))!;
  const offered = await offerTask({ taskId: 'T-1', store: there, repos: reposOf(s.dst, state), layout: thereLayout, workspace: s.dst, machine: 'droplet', to: 'laptop', goesOn: false });
  assert.equal(offered.status, 'offered', JSON.stringify(offered));
  const hereLayout = workspaceLayout(s.src);
  const before = git(path.join(s.src, 'api'), 'rev-parse', BRANCH);
  const receive = (archive: string) => importTask({ archive, layout: hereLayout, workspace: s.src, here: { config: { agents: { planner: {}, developer: {} }, repos: {}, baseBranch: 'main' } as never, claude: true } });
  const r = await takeOffer({ taskId: 'T-1', link: sshOfferLink({ machine: s.machine, ssh: sshProcess() }), me: 'laptop', layout: hereLayout, receive });
  assert.deepEqual(r, { status: 'taken', taskId: 'T-1', goesOn: false });
  assert.equal(git(path.join(s.src, 'api'), 'rev-parse', BRANCH), before);

});

test('handoff over ssh: a task begun here whose checkout is gone is not offered: its work may be in it', async () => {
  const s = await scene({ dst: 'clone' });
  fs.renameSync(path.join(s.src, 'api'), path.join(s.src, 'api-moved'));
  const layout = workspaceLayout(s.src);
  const begun = await offerTask({ taskId: 'T-1', store: s.store, repos: reposOf(s.src, (await s.store.current('T-1'))!), layout, workspace: s.src, machine: 'laptop', to: 'droplet', goesOn: false });
  assert.ok(begun.status === 'refused' && begun.blocks[0]?.code === 'not_repo', JSON.stringify(begun));
});
