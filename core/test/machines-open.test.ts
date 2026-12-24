// Your machines as the dashboard opens them (machines-open.ts): machines.yaml read at start and as it changes.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { machinesFile } from '../src/machines';
import { openMachines } from '../src/machines-open';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('machines: machines.yaml is read at start and again as it changes; a mistake goes to the log and the rest connect', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-machines-'));
  fs.mkdirSync(path.join(home, '.claudestrator'));
  fs.writeFileSync(machinesFile(home), 'machines:\n  - { name: box, ssh: build, workspace: ~/app }\n  - { name: bad, ssh: -oProxyCommand=x, workspace: /x }\n');
  const logged: string[] = [];
  const ran: string[] = [];
  const ssh = {
    run: async (host: string) => (ran.push(host), { code: 255, stdout: '', stderr: `ssh: connect to host ${host} port 22: Connection refused` }),
    forward: () => ({ ready: Promise.resolve(), onExit: () => {}, close: () => {} }),
  };
  const m = openMachines({ home, ssh, onChange: () => {}, log: (_level, message) => logged.push(message) });
  t.after(() => {
    m.dispose();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await m.reload();
  await sleep(50);
  assert.deepEqual(m.machines.list().map((x) => [x.name, x.state, x.error]), [['box', 'unreachable', 'ssh: connect to host build port 22: Connection refused']]);
  assert.deepEqual(logged, [`${machinesFile(home)}: bad: ssh is a host of ~/.ssh/config or user@host`]);
  fs.writeFileSync(machinesFile(home), 'machines:\n  - { name: gpu, ssh: gpu, workspace: /srv/app }\n');
  for (let i = 0; i < 100 && m.machines.list()[0]?.name !== 'gpu'; i++) await sleep(20);
  assert.deepEqual(m.machines.list().map((x) => x.name), ['gpu']);
  assert.deepEqual(ran, ['build', 'gpu']);

  await m.save('mini', { name: 'mini', ssh: 'mini.lan', workspace: '~/app' });
  assert.deepEqual(m.machines.list().map((x) => [x.name, x.ssh, x.workspace]), [['gpu', 'gpu', '/srv/app'], ['mini', 'mini.lan', '~/app']], 'reached at once');
  assert.equal(fs.statSync(machinesFile(home)).mode & 0o777, 0o600);
  await m.save('gpu', null);
  assert.deepEqual(m.machines.list().map((x) => x.name), ['mini']);
});

test('machines: the first machine makes machines.yaml, for you alone; one that cannot be read is not written over', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-machines-'));
  const ssh = { run: async () => ({ code: 255, stdout: '', stderr: 'no' }), forward: () => ({ ready: Promise.resolve(), onExit: () => {}, close: () => {} }) };
  const m = openMachines({ home, ssh, onChange: () => {}, log: () => {} });
  t.after(() => {
    m.dispose();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await m.save('box', { name: 'box', ssh: 'build', workspace: '~/app' });
  assert.deepEqual(m.machines.list().map((x) => x.name), ['box']);
  assert.equal(fs.statSync(machinesFile(home)).mode & 0o777, 0o600);
  // A folder in its place: read as anything but a missing file.
  fs.rmSync(machinesFile(home));
  fs.mkdirSync(machinesFile(home));
  await assert.rejects(m.save('mini', { name: 'mini', ssh: 'mini', workspace: '~/app' }), /EISDIR/);
  assert.ok(fs.statSync(machinesFile(home)).isDirectory());
});
