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

test('guard: sed reads a label as GNU sed does, to a ; or a space, and finds the e or w command after it', async () => {
  for (const command of [
    `sed ':a;e rm -rf ~' src/x`,
    `sed 't;e rm -rf ~' src/x`,
    `sed 'T;e rm -rf ~' src/x`,
    `sed 'bx;e rm -rf ~
:x' src/x`,
    `sed ':a;w /home/u/x' src/x`,
    `sed 'b;s/a/b/w /home/u/x' src/x`,
    `sed 's/a/b/;:a;s/b/c/e' src/x`,
  ]) assert.equal(await allowed(command), false, command);
  for (const command of ["sed ':a;N;$!ba;s/\\n/ /g' src/x", "sed -n '/a/{:l;N;/b/!bl;p}' src/x", "sed -e :a -e '$!N;s/\\n//;ta' src/x"]) assert.equal(await allowed(command), true, command);
});

test('guard: sed reads a long option written short (--ex, --fi, --in-pl) and BSD -I as the options they are', async () => {
  for (const command of [`sed --ex='1e rm -rf ~' src/x`, 'sed --in-pl s/a/b/ /home/u/.bashrc', "sed -I '' s/a/b/ /home/u/.bashrc", 'sed -I.bak s/a/b/ /home/u/.bashrc']) {
    assert.equal(await allowed(command), false, command);
  }
  assert.equal(await allowed('sed --fi=s.sed src/x', ctx({ readFile: async () => '1e rm -rf ~' })), false, 'the file of --fi is read');
  assert.equal(await allowed('sed --in-pl s/a/b/ src/x'), true, 'in place inside the stage');
});

test('guard: awk is refused what runs or writes a file the guard does not read: -i, @include, -l, @load, -W, --e, its own output files', async () => {
  const c = ctx({ readFile: async () => REMOVES_HOME });
  for (const command of [
    `gawk -i ./lib.awk 'BEGIN{}'`,
    `gawk --include=lib 'BEGIN{}'`,
    `gawk '@include "lib"
BEGIN{}'`,
    `gawk -l ./ext 'BEGIN{}'`,
    `gawk '@load "rwarray"; BEGIN{a[1]=1; writea("/home/u/x", a)}'`,
    'gawk -l rwarray src/x',
    'gawk --e prog.awk',
    'mawk -W exec prog.awk',
    'gawk -W exec=prog.awk',
    `gawk -d/home/u/x 'BEGIN{}'`,
    `gawk --dump-variables=/home/u/x 'BEGIN{}'`,
    `gawk -o/home/u/x 'BEGIN{}'`,
    `gawk --pretty-print=/home/u/x 'BEGIN{}'`,
    `gawk -p/home/u/x 'BEGIN{}'`,
    `gawk --profile=/home/u/x 'BEGIN{}'`,
  ]) assert.equal(await allowed(command, c), false, command);
});

test('guard: gawk inplace written any way rewrites the files it reads, and a program given with -e or --source is read for what it writes', async () => {
  for (const command of [
    `gawk -iinplace '{print}' /home/u/.bashrc`,
    `gawk --include=inplace '{print}' /home/u/.bashrc`,
    `gawk '@include "inplace"
{print}' /home/u/.bashrc`,
    `gawk -i inplace '{print}' /home/u/a=b`,
    `gawk --source='BEGIN{print 1 > "/home/u/x"}'`,
    `gawk -e'BEGIN{print 1 > "/home/u/x"}'`,
  ]) assert.equal(await allowed(command), false, command);
  for (const command of [`gawk -i inplace '{gsub(/a/,"b")}1' src/x`, `gawk -iinplace '{print}' src/x x=1`]) assert.equal(await allowed(command), true, command);
});

test('guard: awk is read token by token, so a regex, a newline or || does not hide a pipe, a call or a file it writes', async () => {
  for (const command of [
    `awk 'BEGIN{ if (/"/) x=1; print "rm -rf ~" | "sh"; if (/"/) x=2 }'`,
    `awk 'BEGIN{ if (1) /"/; print "rm -rf ~" | "sh"; if (1) /"/ }'`,
    `awk 'BEGIN{print "rm -rf ~",
"" | "sh"}'`,
    `awk 'BEGIN{ print 1||0 | "rm -rf ~" }'`,
    `awk 'BEGIN{ print (/;/) | "rm -rf ~" }'`,
    `awk 'BEGIN{ print (/}/) | "rm -rf ~" }'`,
    `gawk 'BEGIN{f="sys" "tem"; @f("rm -rf ~")}'`,
    `awk 'BEGIN{print "x",
"y" > "/home/u/x"}'`,
    `awk 'BEGIN{ print (/;/) > "/home/u/x" }'`,
    `awk 'BEGIN{ x = getline /2/ 1 }'`,
  ]) assert.equal(await allowed(command), false, command);
  for (const command of [
    `awk 'BEGIN{printf "a>b\\n" > "src/out.txt"}'`,
    `awk '{print "| " $1 " |"}' src/x`,
    `awk '/a|b/ {n++} END {print n}' src/x`,
    `awk '{ sub(/[^/]+$/, ""); print }' src/x`,
    `awk '{ n = $2 / 2; print n > "src/out.txt" }' src/x`,
    `awk '{print "x -> y" > "src/out.txt"}' src/x`,
    `gawk '@namespace "ns"
BEGIN{print 1}'`,
  ]) assert.equal(await allowed(command), true, command);
});

test('guard: a script file the same command line names elsewhere is refused: the line may write it after the guard read it', async () => {
  const c = ctx({ readFile: async () => 's/a/b/' });
  for (const command of [`printf '1e rm -rf ~\\n' > s.sed; sed -f s.sed src/x`, 'cp /tmp/e.sed s.sed && sed -f s.sed src/x', `printf 'BEGIN{}' > p.awk && awk -f p.awk src/x`]) {
    assert.equal(await allowed(command, c), false, command);
  }
  assert.equal(await allowed('sed -f s.sed src/x', c), true, 'a script the line only reads');
  assert.equal(await allowed('sed -fs.sed src/x && cat src/x', c), true, 'its name attached to -f');
});

test('guard: a script read from the input or a device is not read by the guard: what it reads there is not what the command reads', async () => {
  const c = ctx({ readFile: async () => '' });
  for (const command of ['echo "1e rm -rf ~" | sed -f /dev/stdin src/x', `sed -f <(echo '1e rm -rf ~') src/x`, `awk -f /proc/self/fd/0 < p.awk`]) {
    assert.equal(await allowed(command, c), false, command);
  }
});

test('guard: a filter between a listing and xargs passes a number on only as the value of an option, not as a file it reads', async () => {
  for (const command of ['ls | sort 5 | xargs rm -f', 'ls | head 5 | xargs rm -f', 'ls | tac 5 | xargs rm -f', 'ls | sort -f 5 | xargs rm -f']) assert.equal(await allowed(command), false, command);
  for (const command of ['ls | sort -k 1,2 | xargs rm -f', 'ls | sort -t : -k2 | xargs rm -f', 'ls | head -n 5 | xargs rm -f', 'ls | uniq -f 1 | xargs rm -f']) assert.equal(await allowed(command), true, command);
});

test('guard: the other shells are read as shells, and what runs a command the guard does not follow is refused', async () => {
  for (const command of [
    "ash -c 'rm -rf ~'",
    "busybox ash -c 'rm -rf ~'",
    "busybox hush -c 'rm -rf ~'",
    "mksh -c 'rm -rf ~'",
    "yash -c 'rm -rf ~'",
    'chpst rm -rf ~',
    'start-stop-daemon -S -x /bin/rm -- -rf /home/u',
    'busybox start-stop-daemon -S -x /bin/rm -- -rf /home/u',
    'run-parts /ws/api/d',
    'busybox --install -s /home/u/.local/bin',
  ]) assert.equal(await allowed(command), false, command);
  for (const command of ["ash -c 'ls src'", 'busybox ls src', 'run-parts --test /ws/api/d']) assert.equal(await allowed(command), true, command);
});
