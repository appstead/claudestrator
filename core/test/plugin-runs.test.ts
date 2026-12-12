// The reviews plugins run by themselves on this machine (~/.claudestrator/runs): listed, their logs followed, stopped,
// run again and dismissed. Processes are a fake: which pids run what, and what was killed or started.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { dismissRun, listRuns, runAgain, runLog, stopRun, type RunProcesses } from '../src/plugin-runs';

const SCRIPT = '/opt/prowl/prowl.mjs';

function machine(t: { after(fn: () => void): void }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-runs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(home, '.claudestrator', 'runs'), { recursive: true });
  fs.mkdirSync(repo);
  const running = new Map<number, string>();
  const killed: number[] = [];
  const started: unknown[] = [];
  const processes: RunProcesses = {
    commandOf: async (pid) => running.get(pid) ?? null,
    kill: (pid) => void killed.push(pid),
    start: (run) => void started.push(run),
  };
  /** A run listed as a plugin lists it; its log holds `log`. */
  const list = (id: string, over: Record<string, unknown> = {}, log = '') => {
    const logFile = path.join(home, `${id}.log`);
    fs.writeFileSync(logFile, log);
    const entry = { plugin: 'prowl', pid: 4242, node: process.execPath, script: SCRIPT, argv: ['7', '--scenario', 'review-fix'], repoRoot: repo, pr: 7, url: 'https://github.com/o/r/pull/7', title: 'Add two', scenario: 'review-fix', log: logFile, startedAt: '2026-12-08T10:00:00.000Z', status: 'running', ...over };
    fs.writeFileSync(path.join(home, '.claudestrator', 'runs', `${id}.json`), JSON.stringify(entry));
    return logFile;
  };
  return { home, repo, running, killed, started, processes, list };
}

test('plugin runs: running, stopped and ended ones, the running first; their round and last line from the log', async (t) => {
  const m = machine(t);
  m.list('prowl-o-r-7', {}, '[prowl] round 1: rev-a reviewing\n[prowl] round 2: fixer fixing 2 finding(s)\n');
  m.list('ccpr-o-r-8', { plugin: 'ccpr', pid: 99, pr: 8, status: 'stopped', startedAt: '2026-12-08T11:00:00.000Z' });
  m.list('prowl-o-r-9', { pid: 77, pr: 9, startedAt: '2026-12-08T09:00:00.000Z' });
  fs.writeFileSync(path.join(m.home, '.claudestrator', 'runs', 'broken.json'), '{ not json');
  m.running.set(4242, `node ${SCRIPT} 7 --fg`);
  // pid 77 went to another program since: that run ended.
  m.running.set(77, '/usr/bin/vim');

  const runs = await listRuns({ home: m.home, processes: m.processes });
  assert.deepEqual(runs.map((r) => [r.id, r.state]), [['prowl-o-r-7', 'running'], ['ccpr-o-r-8', 'stopped'], ['prowl-o-r-9', 'ended']]);
  assert.deepEqual({ ...runs[0], repoRoot: '' }, { id: 'prowl-o-r-7', plugin: 'prowl', pr: 7, url: 'https://github.com/o/r/pull/7', title: 'Add two', repo: 'o/r', repoRoot: '', scenario: 'review-fix', startedAt: '2026-12-08T10:00:00.000Z', state: 'running', log: true, round: 2, last: '[prowl] round 2: fixer fixing 2 finding(s)' });
  assert.deepEqual(await listRuns({ home: path.join(m.home, 'nobody'), processes: m.processes }), [], 'no list: none');
});

test('plugin runs: a log is read from where the last look ended, and from its start again once it started over', async (t) => {
  const m = machine(t);
  const log = m.list('prowl-o-r-7', {}, 'one\n');
  const first = await runLog({ home: m.home, id: 'prowl-o-r-7', from: null });
  assert.deepEqual(first, { text: 'one\n', next: 4, reset: false });
  fs.appendFileSync(log, 'two\n');
  assert.deepEqual(await runLog({ home: m.home, id: 'prowl-o-r-7', from: first.next }), { text: 'two\n', next: 8, reset: false });
  fs.writeFileSync(log, 'new\n');
  assert.deepEqual(await runLog({ home: m.home, id: 'prowl-o-r-7', from: 8 }), { text: 'new\n', next: 4, reset: true });
  await assert.rejects(runLog({ home: m.home, id: '../config', from: null }), /No run/);
});

test('plugin runs: one in a terminal has no log: it is listed all the same, stopped, and followed once it runs again with one', async (t) => {
  const m = machine(t);
  m.list('ccpr-o-r-7', { plugin: 'ccpr', log: null });
  m.running.set(4242, `node ${SCRIPT} 7 --fg`);
  const at = { home: m.home, id: 'ccpr-o-r-7', processes: m.processes };
  const [run] = await listRuns(at);
  assert.deepEqual([run!.state, run!.log, run!.round, run!.last], ['running', false, null, '']);
  await stopRun(at);
  assert.deepEqual(m.killed, [4242]);
  const none = await runLog({ home: m.home, id: at.id, from: null });
  assert.deepEqual(none, { text: '', next: 0, reset: false });
  m.list('ccpr-o-r-7', { plugin: 'ccpr' }, 'round 1\n');
  assert.deepEqual(await runLog({ home: m.home, id: at.id, from: none.next }), { text: 'round 1\n', next: 8, reset: false });

  m.list('bad', { log: 5 });
  assert.equal((await listRuns(at)).length, 1, 'a log that is no path is no run');
});

test('plugin runs: only a running one is stopped, and only its own process; one not running runs again with --force, or goes', async (t) => {
  const m = machine(t);
  m.list('prowl-o-r-7');
  const at = { home: m.home, id: 'prowl-o-r-7', processes: m.processes };

  m.running.set(4242, '/usr/bin/vim');
  await assert.rejects(stopRun(at), /not running/, 'its pid is another program now');
  m.running.set(4242, `node ${SCRIPT} 7 --fg`);
  await stopRun(at);
  assert.deepEqual(m.killed, [4242]);
  const asked: string[] = [];
  const yes = async (q: { message: string; detail: string }) => void asked.push(q.detail);
  await assert.rejects(runAgain({ ...at, confirm: yes }), /still running/);
  await assert.rejects(dismissRun(at), /still running/);

  m.running.clear();
  fs.writeFileSync(SCRIPT_FILE(m), '');
  m.list('prowl-o-r-7', { script: SCRIPT_FILE(m), argv: ['7', '--scenario', 'review-fix', '--force', '--trust'] });
  await assert.rejects(runAgain({ ...at, confirm: async () => Promise.reject(new Error('you did not allow it')) }), /did not allow/);
  assert.deepEqual(m.started, [], 'nothing runs without your yes');
  await runAgain({ ...at, confirm: yes });
  assert.deepEqual(asked, [`${process.execPath} ${SCRIPT_FILE(m)} 7 --scenario review-fix --trust --force\n\nin ${m.repo}`]);
  assert.deepEqual(m.started, [{ node: process.execPath, script: SCRIPT_FILE(m), argv: ['7', '--scenario', 'review-fix', '--trust', '--force'], cwd: m.repo }]);
  await dismissRun(at);
  assert.deepEqual(await listRuns({ home: m.home, processes: m.processes }), []);
});

test('plugin runs: one whose script is gone is not run again', async (t) => {
  const m = machine(t);
  m.list('prowl-o-r-7', { status: 'stopped' });
  await assert.rejects(runAgain({ home: m.home, id: 'prowl-o-r-7', processes: m.processes, confirm: async () => undefined }), /prowl\.mjs is gone/);
  assert.deepEqual(m.started, []);
});

const SCRIPT_FILE = (m: { home: string }): string => path.join(m.home, 'prowl.mjs');

test('plugin runs: an entry with a URL that does not parse is left out, not the list; only its node running its script is the run', async (t) => {
  const m = machine(t);
  m.list('prowl-o-r-7');
  m.list('prowl-o-r-8', { pr: 8, url: 'not a url' });
  m.running.set(4242, `vim ${SCRIPT}`);
  assert.deepEqual((await listRuns({ home: m.home, processes: m.processes })).map((r) => [r.id, r.state]), [['prowl-o-r-7', 'ended']], 'a process that only names the script is not it');
  m.running.set(4242, `node /tmp/other.mjs ${SCRIPT}`);
  await assert.rejects(stopRun({ home: m.home, id: 'prowl-o-r-7', processes: m.processes }), /not running/);
  m.running.set(4242, `${process.execPath} ${SCRIPT}`);
  await stopRun({ home: m.home, id: 'prowl-o-r-7', processes: m.processes });
  assert.deepEqual(m.killed, [4242]);
});
