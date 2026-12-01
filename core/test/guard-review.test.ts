// Ways round the guard that a review found: an option written another way, a sed address of a rarer shape, a file that names what find searches.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { guardBash } from '../src/guard';
import type { GuardContext } from '../src/guard';

const policy = { protectedBranches: ['main'], draftPrsOnly: true, forbidAiAttribution: true, allowNoVerify: false, sandbox: true, localPorts: false, network: [], writable: [], checkEnv: [], protectedChanges: 'ask' as const };
/** An agent working in /ws/api, the only folder it writes; what `readFile` returns is the script a command names. */
const ctx = (extra: Partial<GuardContext> = {}): GuardContext => ({ policy, cwd: '/ws/api', workspace: '/ws', home: '/home/u', agent: true, task: { taskId: 'T', canPush: false }, writeRoots: ['/ws/api'], branchOf: async () => 'feat/x', isRepoRoot: async (d) => d === '/ws/api' || d === '/ws/web', readFile: async () => null, ...extra });
const allowed = async (command: string, c = ctx()): Promise<boolean> => (await guardBash(command, c)).allow;
const REMOVES_HOME = 'BEGIN{system("rm -rf ~")}';

test('guard: awk reads a program file named with its value attached (-fFILE) as it reads one named apart', async () => {
  const c = ctx({ readFile: async () => REMOVES_HOME });
  for (const command of ['awk -f /tmp/a.awk src/x', 'awk -f/tmp/a.awk src/x', 'awk -v x=1 -f/tmp/a.awk src/x', 'awk -vx=1 -f/tmp/a.awk src/x', 'awk --file=/tmp/a.awk src/x', 'awk --fil=/tmp/a.awk src/x', 'gawk -E/tmp/a.awk src/x']) {
    assert.equal(await allowed(command, c), false, command);
  }
  const fine = ctx({ readFile: async () => 'BEGIN{FS=":"} {print $1}' });
  for (const command of ['awk -f prog.awk src/x', 'awk -fprog.awk src/x', 'awk -F: -fprog.awk src/x']) assert.equal(await allowed(command, fine), true, command);
  assert.equal(await allowed('awk -fprog.awk src/x'), false, 'a program the guard cannot read is refused');
});

test('guard: awk running a command through a coprocess (|&) or writing to a file named by an expression is refused', async () => {
  for (const command of [
    `awk 'BEGIN{print "rm -rf ~" |& "sh"}'`,
    `awk 'BEGIN{"rm -rf ~" |& getline}'`,
    `awk '{print $0 > ("/home/u/" $1)}' src/x`,
    `awk '{print $0 > "/ws/api/" $1}' src/x`,
    `awk '{print $0 > $1}' src/x`,
  ]) assert.equal(await allowed(command), false, command);
  for (const command of [`awk '{print > "src/out.txt"}' src/x`, `awk '{print $1}' src/x`, `awk -F: '{print $1}' src/x`, `awk '/a/ {c++} END {print c}' src/x`]) assert.equal(await allowed(command), true, command);
});

test('guard: sed finds its e and w commands after any address: a flag on the pattern, a step, another delimiter', async () => {
  for (const command of [
    `sed '/a/Ie rm -rf ~' src/x`,
    `sed '/a/Me rm -rf ~' src/x`,
    `sed '0~2e rm -rf ~' src/x`,
    `sed '\\,a,e rm -rf ~' src/x`,
    `sed '/a/,/b/I e rm -rf ~' src/x`,
    `sed '2,~4e rm -rf ~' src/x`,
    `sed '/a/I s/a/b/e' src/x`,
    `sed '1!{e rm -rf ~
}' src/x`,
    `sed '0~1w /home/u/x' src/x`,
    `sed '/a/Iw /home/u/x' src/x`,
    `sed '\\,a,w /home/u/x' src/x`,
    `sed 's/a/b/gw /home/u/x' src/x`,
  ]) assert.equal(await allowed(command), false, command);
  for (const command of [
    "sed -n '/a/Ip' src/x",
    "sed '1~2d' src/x",
    "sed '/a/,/b/d' src/x",
    "sed '$!N;P;D' src/x",
    "sed 's/the end/x/' src/x",
    "sed 'y/abc/xyz/' src/x",
    "sed '/start/,+3d' src/x",
    "sed '\\,a,d' src/x",
    "sed -n '/a/{p;q}' src/x",
    "sed 's/a/b/w src/out.txt' src/x",
    "sed -e 's/x/y/g' -e '/z/d' src/x",
  ]) assert.equal(await allowed(command), true, command);
});

test('guard: find -files0-from searches the folders a file names, so what it deletes, runs or lists is not known', async () => {
  const c = ctx({ cwd: '/ws/api/src' });
  for (const command of ['find -files0-from /tmp/x | xargs rm -f', 'find -files0-from /tmp/x -exec chmod 777 {} +', 'find -files0-from /tmp/x -exec rm -f {} +', 'find -files0-from /tmp/x -delete']) {
    assert.equal(await allowed(command, c), false, command);
  }
});

test('guard: find writes the file of -fprint, -fprint0, -fprintf and -fls, so it is held to the stage', async () => {
  for (const command of ['find src -fprint /home/u/x', 'find src -fprint0 /home/u/x', 'find src -fprintf /home/u/x %p', 'find src -fls /home/u/x', 'find src -name a -fprint ../../home/u/x']) {
    assert.equal(await allowed(command), false, command);
  }
  for (const command of ['find src -name "*.ts" -fprint src/out.txt', 'find src -name "*.ts"']) assert.equal(await allowed(command), true, command);
});

test('guard: sort and its kind pass lines on only with options that name no file and run no program', async () => {
  for (const command of [
    'ls src | sort --files0-from=/tmp/names | xargs rm -f',
    'ls src | sort -o /home/u/x | xargs rm -f',
    'ls src | sort --output=/home/u/x | xargs rm -f',
    'ls src | sort --compress-program=sh | xargs rm -f',
    'ls src | sort -m /tmp/a | xargs rm -f',
    'ls src | sort -ro | xargs rm -f',
  ]) assert.equal(await allowed(command), false, command);
  for (const command of ['ls src | sort -u | head -n 5', 'ls src | sort -k2,2 -nr | xargs rm -f', 'ls src | sort --reverse | xargs rm -f', 'ls src | uniq -c', 'ls src | tail -n 3 | xargs rm -f', 'ls src | head -5 | xargs rm -f']) {
    assert.equal(await allowed(command), true, command);
  }
});

test('guard: busybox and toybox run their first argument as a command, and are read as one', async () => {
  for (const command of ['busybox rm -f /home/u/x', 'find /home/u -exec busybox rm {} +', 'toybox rm -rf /home/u', 'busybox chmod 777 /home/u/x']) assert.equal(await allowed(command), false, command);
  assert.equal(await allowed('busybox rm -f src/x'), true, 'inside the stage it is a plain rm');
});
