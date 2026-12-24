// Your other machines, over ssh: machines.yaml narrowed, the command that starts an engine there, and each machine
// connecting, failing and trying again on its own, with a fake ssh (its "remote" engines are sockets here) and a fake clock.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';

import { Machines, editMachines, ensureCommand, parseMachines, type Clock, type Forward, type MachineView, type Ssh } from '../src/machines';
import { frame, lineReader, parseToDaemon } from '../src/daemon/protocol';
import { socketHome } from './fixtures/socket-home';

test('machines: machines.yaml is narrowed, with what is wrong by machine; ssh never gets an option for a host', () => {
  const { machines, errors } = parseMachines(`machines:
  - { name: build box, ssh: build, workspace: ~/work/app }
  - { name: gpu, ssh: me@gpu.lan, workspace: /srv/app, cli: /opt/bin/claudestrator }
  - { name: evil, ssh: -oProxyCommand=sh, workspace: /x }
  - { name: rel, ssh: r, workspace: work/app }
  - { name: gpu, ssh: other, workspace: /y }
`);
  assert.deepEqual(machines, [
    { name: 'build box', ssh: 'build', workspace: '~/work/app', cli: '~/.local/bin/claudestrator' },
    { name: 'gpu', ssh: 'me@gpu.lan', workspace: '/srv/app', cli: '/opt/bin/claudestrator' },
  ]);
  assert.deepEqual(errors, ['evil: ssh is a host of ~/.ssh/config or user@host', 'rel: workspace is an absolute path, or one from ~/', 'gpu: named twice']);
  assert.deepEqual(parseMachines(''), { machines: [], errors: [] });
  assert.equal(ensureCommand(machines[0]!), `"$HOME"/'.local/bin/claudestrator' daemon ensure --print --workspace "$HOME"/'work/app'`);
  assert.equal(ensureCommand({ ...machines[1]!, workspace: "/srv/it's" }), `'/opt/bin/claudestrator' daemon ensure --print --workspace '/srv/it'\\''s'`);
});

test('machines: a machine is added, changed and removed in the file, the rest of it as you wrote it', () => {
  const box = { name: 'box', ssh: 'dev@box', workspace: '~/app' };
  const first = editMachines('', { name: 'box', machine: box });
  assert.deepEqual(parseMachines(first).machines.map((m) => [m.name, m.ssh, m.workspace]), [['box', 'dev@box', '~/app']]);

  const mine = `# mine\nmachines:\n  - name: gpu # the big one\n    ssh: gpu\n    workspace: /srv/app\n    cli: /opt/bin/claudestrator\n  - { name: bad, ssh: -x, workspace: /x }\nother: 1\n`;
  const renamed = editMachines(mine, { name: 'gpu', machine: { name: 'gpu2', ssh: 'gpu.lan', workspace: '/srv/app' } });
  assert.deepEqual(parseMachines(renamed).machines, [{ name: 'gpu2', ssh: 'gpu.lan', workspace: '/srv/app', cli: '/opt/bin/claudestrator' }], 'its own cli stays');
  for (const kept of ['# mine', '# the big one', 'name: bad', 'other: 1']) assert.ok(renamed.includes(kept), kept);
  const gone = editMachines(mine, { name: 'gpu', machine: null });
  assert.deepEqual(parseMachines(gone).machines, []);
  assert.ok(gone.includes('name: bad'));

  assert.throws(() => editMachines(mine, { name: 'nope', machine: null }), /no machine named nope/);
  assert.throws(() => editMachines(mine, { name: 'evil', machine: { ...box, name: 'evil', ssh: '-oProxyCommand=sh' } }), /evil: ssh is a host/);
  assert.throws(() => editMachines(mine, { name: 'rel', machine: { ...box, name: 'rel', workspace: 'app' } }), /rel: workspace is an absolute path/);
  assert.throws(() => editMachines('machines: [', { name: 'box', machine: box }), /is not YAML/);
  assert.throws(() => editMachines('machines: 3', { name: 'box', machine: box }), /not a list/);
});

interface Engine {
  socket: string;
  calls: { method: string; params: unknown }[];
  /** Ends every connection, as an engine that exits does. */
  kill(): void;
  close(): Promise<unknown>;
}

/** An engine "on the machine": two tasks, one waiting at its plan; it records what it is asked. */
async function engine(dir: string, token: string): Promise<Engine> {
  const socket = path.join(dir, `engine-${Math.random().toString(36).slice(2)}.sock`);
  const calls: Engine['calls'] = [];
  const conns = new Set<net.Socket>();
  const server = net.createServer((c) => {
    conns.add(c);
    c.on('error', () => undefined);
    c.on(
      'data',
      lineReader(
        (line) => {
          const r = parseToDaemon(line);
          if (!r.ok) return;
          if (r.msg.type === 'hello') return void (r.msg.token === token ? c.write(frame({ type: 'welcome', pid: 7, version: '1.0.0', protocol: 1 })) : c.destroy());
          calls.push({ method: r.msg.method, params: r.msg.params });
          const value =
            r.msg.method === 'tasks'
              ? [
                  { taskId: 'T-2', title: 'Rate limits', scenario: 'deliver', status: 'Plan approval', state: 'waiting', updatedAt: '2026-11-30T10:00:00Z' },
                  { taskId: 'T-3', title: 'Bets cap', scenario: 'deliver', status: 'Stopped', state: 'stopped', updatedAt: '2026-11-29T12:00:00Z', offeredTo: 'laptop' },
                  { taskId: 'T-1', title: 'Login fix', scenario: 'deliver', status: 'Done', state: 'done', updatedAt: '2026-11-29T10:00:00Z', offeredTo: 7 },
                ]
              : r.msg.method === 'offer'
                ? { handoffId: 'a'.repeat(32), to: 'laptop', goesOn: false, at: 'now' }
              : r.msg.method === 'task'
                ? { taskId: 'T-2', checkpoint: { id: 'approve-plan', options: ['approve', 'change', 'stop'], text: '## Plan' } }
                : null;
          c.write(frame({ type: 'res', id: r.msg.id, ok: true, value }));
        },
        () => c.destroy()
      )
    );
  });
  await new Promise<void>((r) => server.listen(socket, r));
  return { socket, calls, kill: () => conns.forEach((c) => c.destroy()), close: () => new Promise((r) => server.close(r)) };
}

/** ssh as the tests need it: per host, what its `daemon ensure --print` says; a forward is a pipe to the engine's socket. */
function fakeSsh(hosts: Record<string, () => { code: number; stdout: string; stderr: string }>): Ssh & { ran: string[] } {
  const ran: string[] = [];
  return {
    ran,
    run: async (host, command) => (ran.push(`${host}: ${command}`), (hosts[host] ?? (() => ({ code: 255, stdout: '', stderr: `ssh: Could not resolve hostname ${host}` })))()),
    forward(_host, local, remote): Forward {
      const exits: ((why: string) => void)[] = [];
      const server = net.createServer((c) => {
        const up = net.connect(remote);
        c.pipe(up).pipe(c);
        up.on('error', () => c.destroy());
        c.on('error', () => up.destroy());
      });
      const ready = new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(local, resolve);
      });
      return { ready, onExit: (fn) => void exits.push(fn), close: () => void server.close() };
    },
  };
}

/** A clock whose timers run when the test says so. */
function fakeClock(): Clock & { timers: { ms: number; fn: () => void }[]; fire(ms: number): void; t: number } {
  const c = {
    t: 1_000_000,
    timers: [] as { ms: number; fn: () => void }[],
    now: () => c.t,
    later: (fn: () => void, ms: number) => {
      const timer = { ms, fn };
      c.timers.push(timer);
      return () => void (c.timers = c.timers.filter((x) => x !== timer));
    },
    fire(ms: number) {
      const due = c.timers.filter((x) => x.ms === ms);
      c.timers = c.timers.filter((x) => x.ms !== ms);
      due.forEach((x) => x.fn());
    },
  };
  return c;
}

test('machines: one removed while it connects leaves no ssh link behind, whichever step it was at', { skip: process.platform === 'win32' && 'unix sockets' }, async () => {
  const dir = socketHome('cs-m-');
  const box = await engine(dir, 'tok-box');
  let answer: () => void = () => {};
  const ssh = fakeSsh({});
  const closed: string[] = [];
  const opened: string[] = [];
  const slow: Ssh = {
    run: () => new Promise((resolve) => (answer = () => resolve({ code: 0, stdout: `${JSON.stringify({ socket: box.socket, token: 'tok-box', protocol: 1 })}\n`, stderr: '' }))),
    forward: (host, local, remote) => {
      opened.push(local);
      const f = ssh.forward(host, local, remote);
      return { ...f, close: () => (closed.push(local), f.close()) };
    },
  };
  const machines = new Machines({ ssh: slow, clock: fakeClock(), socketDir: path.join(dir, 'sockets'), onChange: () => {} });
  try {
    machines.set([{ name: 'box', ssh: 'build', workspace: '/app', cli: '/c' }]);
    machines.set([]);
    answer();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(opened, [], 'closed before ssh answered: no link made');

    machines.set([{ name: 'box', ssh: 'build', workspace: '/app', cli: '/c' }]);
    answer();
    await until(() => opened.length === 1, 'the link');
    machines.set([]);
    await until(() => closed.length === 1, 'the link closed');
  } finally {
    machines.set([]);
    await box.close();
  }
});

const until = async <T>(fn: () => T | null | undefined | false, what: string): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('machines: each connects on its own; one down tries again later and later, the other lists its tasks, their questions, and takes answers', { skip: process.platform === 'win32' && 'unix sockets' }, async () => {
  const dir = socketHome('cs-m-');
  const box = await engine(dir, 'tok-box');
  const reach = (token: string) => () => ({ code: 0, stdout: `${JSON.stringify({ socket: box.socket, token, protocol: 1, pid: 7, version: '1.0.0' })}\n`, stderr: '' });
  const ssh = fakeSsh({ build: reach('tok-box'), stale: reach('tok-old'), old: () => ({ code: 0, stdout: JSON.stringify({ socket: box.socket, token: 'tok-box', protocol: 99 }), stderr: '' }) });
  const clock = fakeClock();
  let changes = 0;
  const machines = new Machines({ ssh, clock, socketDir: path.join(dir, 'sockets'), onChange: () => changes++ });
  const view = (name: string): MachineView => machines.list().find((m) => m.name === name)!;
  try {
    machines.set([
      { name: 'box', ssh: 'build', workspace: '~/app', cli: '~/.local/bin/claudestrator' },
      { name: 'down', ssh: 'nowhere', workspace: '/app', cli: '/c' },
      { name: 'stale', ssh: 'stale', workspace: '/app', cli: '/c' },
      { name: 'old', ssh: 'old', workspace: '/app', cli: '/c' },
    ]);
    await until(() => view('box').state === 'connected', 'box to connect');
    assert.deepEqual(view('box').tasks.map((t) => [t.taskId, t.checkpoint && t.checkpoint.id, t.offeredTo]), [['T-2', 'approve-plan', null], ['T-3', null, 'laptop'], ['T-1', null, null]], 'with the question of the one that waits, and the machine one is offered to');
    assert.equal(fs.statSync(path.join(dir, 'sockets')).mode & 0o777, 0o700);

    await until(() => view('down').state === 'unreachable', 'down to fail');
    assert.deepEqual([view('down').error, view('down').retryAt], ['ssh: Could not resolve hostname nowhere', clock.t + 2000]);
    await until(() => view('stale').state === 'unreachable', 'a stale token to fail');
    assert.match(view('stale').error!, /closed the connection \(its token changed\?\)/);
    await until(() => view('old').state === 'unreachable', 'another protocol to fail');
    assert.match(view('old').error!, /speaks protocol 99, this one 1: update one of them/);

    clock.fire(2000);
    await until(() => view('down').retryAt === clock.t + 4000, 'the next try, later');
    assert.equal(view('box').state, 'connected', 'one down holds no other back');

    await machines.answer({ machine: 'box', taskId: 'T-2', option: 'change', feedback: 'Keep v1' });
    assert.deepEqual(box.calls.filter((c) => c.method === 'answer'), [{ method: 'answer', params: { taskId: 'T-2', option: 'change', feedback: 'Keep v1' } }]);
    await machines.answer({ machine: 'box', taskId: 'T-2', option: 'push', at: 'A', confirmed: true });
    assert.deepEqual(box.calls.filter((c) => c.method === 'answer').at(-1)!.params, { taskId: 'T-2', option: 'push', at: 'A', confirmed: true }, 'your yes to what goes out from there');
    await assert.rejects(machines.stop('down', 'T-1'), /down is not connected/);
    assert.equal((await machines.offer({ machine: 'box', taskId: 'T-3', to: 'laptop' })).to, 'laptop');
    assert.deepEqual(box.calls.filter((c) => c.method === 'offer'), [{ method: 'offer', params: { taskId: 'T-3', to: 'laptop' } }]);

    box.kill();
    await until(() => view('box').state === 'unreachable', 'box to notice its connection closed');
    assert.equal(view('box').error, 'the connection to its engine closed: the ssh link dropped, or the engine stopped');
    clock.fire(2000);
    await until(() => view('box').state === 'connected', 'box to connect again');
    assert.ok(changes > 0);

    machines.set([]);
    assert.deepEqual(machines.list(), [], 'removed from the config: gone');
  } finally {
    machines.dispose();
    await box.close();
  }
});
