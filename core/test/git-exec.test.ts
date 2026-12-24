// How Claudestrator runs git and other commands: a timeout or a Stop ends the whole process group, and a git that
// talks to a remote never waits for a person.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { exec, nonInteractiveGit } from '../src/git';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = async (pid: number): Promise<boolean> => {
  for (let i = 0; i < 40; i++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

test('exec: a timeout ends what the command started too, not only the command', { skip: process.platform === 'win32' }, async () => {
  // The shell prints the pid of its background child at once, then waits for it: as ssh under a `git fetch` does.
  const r = await exec('sh', ['-c', 'sleep 60 & echo $!; wait'], { timeoutMs: 400 });
  assert.equal(r.code, 124);
  assert.match(r.stderr, /killed after/);
  const child = Number.parseInt(r.stdout, 10);
  assert.ok(child > 0, r.stdout);
  assert.equal(await gone(child), true, 'the sleep it started is gone');
});

test('exec: a Stop ends the whole group, and the exit is 130', { skip: process.platform === 'win32' }, async () => {
  const stop = new AbortController();
  const running = exec('sh', ['-c', 'sleep 60 & echo $! > /dev/stderr; wait'], { timeoutMs: 30000, signal: stop.signal });
  await new Promise((r) => setTimeout(r, 300));
  stop.abort();
  const r = await running;
  assert.equal(r.code, 130);
  const child = Number.parseInt(r.stderr, 10);
  assert.ok(child > 0, r.stderr);
  assert.equal(await gone(child), true);
});

test('exec: a command that ends in time is not touched, and the timer does not outlive it', async () => {
  const r = await exec('sh', ['-c', 'echo done'], { timeoutMs: 60000 });
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'done']);
});

test('exec: a process the command left in a group of its own, its output still open, is not waited for', { skip: process.platform === 'win32' }, async () => {
  const leave = (then: string): string => `const c = require('child_process').spawn('sleep', ['8'], { detached: true, stdio: 'inherit' }); c.unref(); process.stdout.write(String(c.pid)); ${then}`;
  for (const [then, timeoutMs, code] of [['', 60000, 0], ['setTimeout(() => {}, 60000)', 700, 124]] as const) {
    const started = Date.now();
    const r = await exec(process.execPath, ['-e', leave(then)], { timeoutMs });
    const ms = Date.now() - started;
    process.kill(Number.parseInt(r.stdout, 10));
    assert.equal(r.code, code, r.stderr);
    assert.ok(ms < 6000, `${ms} ms: it did not wait for the sleep`);
  }
});

test('exec: the output of a command that ended is read whole, however late the event loop gets to it', async () => {
  const running = exec(process.execPath, ['-e', "process.stdout.write('x'.repeat(3_000_000))"], { timeoutMs: 60000 });
  // The loop is held again and again for longer than the wait for more output, as a big synchronous parse does.
  let held = 0;
  const hold = setInterval(() => {
    if (++held > 4) return clearInterval(hold);
    for (const until = Date.now() + 700; Date.now() < until; );
  }, 50);
  const r = await running;
  clearInterval(hold);
  assert.deepEqual([r.code, r.stdout.length], [0, 3_000_000]);
});

test('git: a command that talks to a remote fails at once where it would ask: no prompt, ssh in batch mode', () => {
  assert.deepEqual(nonInteractiveGit({ env: {}, sshCommand: undefined }), { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' });
  // What the user already set stays, with the option added.
  assert.equal(nonInteractiveGit({ env: { GIT_SSH_COMMAND: 'ssh -i ~/.ssh/work' }, sshCommand: undefined }).GIT_SSH_COMMAND, 'ssh -i ~/.ssh/work -o BatchMode=yes');
  assert.equal(nonInteractiveGit({ env: {}, sshCommand: 'ssh -J jump' }).GIT_SSH_COMMAND, 'ssh -J jump -o BatchMode=yes', 'core.sshCommand is the base when there is no variable');
  assert.equal(nonInteractiveGit({ env: { GIT_SSH_COMMAND: 'ssh -i k', }, sshCommand: 'ssh -J jump' }).GIT_SSH_COMMAND, 'ssh -i k -o BatchMode=yes', 'git itself prefers the variable');
  assert.equal(nonInteractiveGit({ env: { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }, sshCommand: undefined }).GIT_SSH_COMMAND, undefined, 'already in batch mode');
  assert.equal('GIT_SSH_COMMAND' in nonInteractiveGit({ env: { GIT_SSH: '/opt/ssh-wrapper' }, sshCommand: undefined }), false, 'a GIT_SSH program is not an ssh command line');
});
