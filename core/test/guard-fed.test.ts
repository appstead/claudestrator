// What deletes, edits in place or changes the mode of files an agent does not name: paths that arrive on stdin, from find, or in a script.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { guardBash } from '../src/guard';
import type { GuardContext } from '../src/guard';

const policy = { protectedBranches: ['main'], draftPrsOnly: true, forbidAiAttribution: true, allowNoVerify: false, sandbox: true, localPorts: false, network: [], writable: [], checkEnv: [], protectedChanges: 'ask' as const };
/** An agent working in /ws/api, the root of its repository; /ws/web is another repository of the workspace. */
const ctx = (extra: Partial<GuardContext> = {}): GuardContext => ({ policy, cwd: '/ws/api', workspace: '/ws', home: '/home/u', agent: true, task: { taskId: 'T', canPush: false }, writeRoots: ['/ws/api'], branchOf: async () => 'feat/x', isRepoRoot: async (d) => d === '/ws/api' || d === '/ws/web', readFile: async () => null, ...extra });
const allowed = async (command: string, c = ctx()): Promise<boolean> => (await guardBash(command, c)).allow;

test('guard: rm, rmdir, unlink, sed -i and chmod of paths read from input are allowed only when what is piped in lists inside the stage', async () => {
  for (const command of [
    'echo /home/u/x | xargs rm',
    'echo /home/u/x | xargs rm -f',
    'echo /home/u/x | xargs rmdir',
    'echo /home/u/x | xargs unlink',
    "echo /home/u/x | xargs sed -i 's/a/b/'",
    'echo /home/u/x | xargs chmod 777',
    'echo /home/u/x | xargs chmod -x',
    'echo /home/u/x | xargs chown root',
    'echo /home/u/x | cat | xargs rm',
    'cat list.txt | xargs rm -f',
    'ls | cat | xargs rm -f',
    'xargs -a list.txt rm -f',
    'xargs --arg-file=list.txt rm',
    'xargs rm < list.txt',
    'xargs rm <<< /home/u/x',
    'xargs rm',
    'ls | xargs rm < list.txt',
    'ls /home/u | xargs rm -f',
    'ls /ws/web | xargs rm -f',
    'ls ../* | xargs rm -f',
    'ls -a | xargs rm -f',
    'ls -la | xargs rm -f',
    'cd /home/u && ls | xargs rm -f',
    'cd /ws && ls | xargs chmod 000',
    'find /home/u -name "*.log" | xargs rm -f',
    'find -L /home/u | xargs rm -f',
    'find . | xargs rm -f',
    'find . -printf "/home/u/%f\\n" | xargs rm -f',
    'grep foo /ws/api/a.txt | xargs rm -f',
    "grep -rl foo . | xargs sed -i 's/foo/bar/'",
    "grep -rl foo /home/u | xargs sed -i 's/foo/bar/'",
    'ls | sort /home/u/list | xargs rm -f',
    'ls | grep -f /home/u/list | xargs rm -f',
    '{ echo /home/u/x; ls; } | xargs rm -f',
    'git -C /home/u ls-files | xargs rm -f',
    'git diff --name-only | xargs rm -f',
    'ls | sh -c "xargs rm"',
  ]) {
    assert.equal(await allowed(command), false, command);
  }
  assert.equal(await allowed('ls | xargs rm -f', ctx({ writeRoots: [] })), false, 'a stage that changes nothing');
  for (const command of [
    'ls | xargs rm -f',
    'ls src | xargs rm -f',
    'ls -1 src | sort | uniq | xargs rm -f',
    'ls | grep tmp | xargs rm -f',
    'ls | head -n 5 | xargs rmdir',
    "find . -name '*.orig' | xargs rm -f",
    "find src -name '*.js' -print0 | xargs -0 rm",
    'find /tmp/x | xargs rm -f',
    "grep -l foo -r src | xargs sed -i 's/foo/bar/'",
    'grep -rl foo src --exclude-dir=node_modules | xargs chmod +x',
    "grep -rl foo . --exclude-dir=.git | xargs sed -i 's/foo/bar/'",
    "git ls-files | xargs sed -i 's/a/b/'",
    'git ls-files src | xargs chmod 644',
    'ls | parallel rm',
    'ls | xargs cat',
    'ls | xargs -n 1 echo',
    'ls | xargs cp -t out',
  ]) {
    assert.equal(await allowed(command), true, command);
  }
});

test('guard: sed -i and chmod name their files however their options are written', async () => {
  for (const command of [
    "sed -i --expression='s/a/b/' /home/u/x",
    "sed -i -es/a/b/ /home/u/x",
    "sed -ni -e p /home/u/x",
    "sed --in-place=.bak -e 's/a/b/' /home/u/x",
    "sed -i '' 's/a/b/' /home/u/x",
    "sed -i -- 's/a/b/' /home/u/x",
    "sed -i 's/a/b/' src/a.ts /home/u/x",
    'chmod -x /home/u/x',
    'chmod u+x,-w /home/u/x',
    'chmod --reference=a.txt /home/u/x',
    'chmod -R 755 /home/u',
    'chmod 600 /ws/web/key',
    'chown root /home/u/x',
    'chown -R root:wheel /home/u',
    'chgrp staff /home/u/x',
  ]) {
    assert.equal(await allowed(command), false, command);
  }
  for (const command of ["sed -i --expression='s/a/b/' src/a.ts", "sed -i -es/a/b/ src/a.ts", "sed -i '' 's/a/b/' src/a.ts", "sed -n -e 's/a/b/p' /home/u/x", 'chmod -x src/a.sh', 'chmod --reference=a.txt src/a.sh', 'chmod -R 755 dist', 'chown root /tmp/x', 'chmod +x scripts/a.sh']) {
    assert.equal(await allowed(command), true, command);
  }
});

test('guard: find changes only what it finds inside the stage, also in a folder of the workspace or through -L', async () => {
  for (const command of [
    'find /home/u -exec chmod 777 {} +',
    'find /home/u -name x -exec rm {} \\;',
    'find /home/u -exec sed -i s/a/b/ {} +',
    'find /home/u -exec chown root {} +',
    "find /home/u -exec sh -c 'rm {}' \\;",
    'find /ws/web -name x -delete',
    'find /ws -name "*.log" -delete',
    'find -L /home/u -name x -delete',
    'find -H /ws/web -name x -exec rm {} +',
    'find . -exec chmod 000 {} +',
    "find . -exec sed -i 's/a/b/' {} +",
    'find .. -name x -exec chmod 000 {} +',
  ]) {
    assert.equal(await allowed(command), false, command);
  }
  for (const command of [
    "find . -name '*.js' -exec chmod 644 {} +",
    'find src -exec chmod 644 {} +',
    "find src -name '*.ts' -exec sed -i 's/a/b/' {} +",
    'find /tmp/x -exec chmod 600 {} +',
    'find /ws/api/dist -name x -delete',
    'find /home/u -name x -exec grep -l foo {} +',
    'find /home/u -name x -exec cp {} src/ \\;',
  ]) {
    assert.equal(await allowed(command), true, command);
  }
});

test('guard: awk that runs a command, sed -f and split --filter are read, and sqlite3 does not take its commands from input', async () => {
  const files: Record<string, string> = { '/ws/api/ok.sed': 's/a/b/', '/ws/api/w.sed': 'w /home/u/out', '/ws/api/e.sed': 's/a/b/e', '/ws/api/ok.awk': '{ print $1 }', '/ws/api/sys.awk': '{ system("rm x") }', '/ws/api/w.awk': '{ print > "/home/u/out" }' };
  const withFiles = ctx({ readFile: async (f) => files[f] ?? null });
  for (const command of [
    `awk 'BEGIN { system("rm -rf /home/u") }'`,
    `awk '{ print $1 | "sh" }' a.txt`,
    `awk '{ "date" | getline d }' a.txt`,
    `gawk -e 'BEGIN { system("x") }'`,
    'awk -f sys.awk a.txt',
    'awk -f w.awk a.txt',
    'awk -f missing.awk a.txt',
    'sed -f w.sed a.txt',
    'sed -f e.sed a.txt',
    'sed -f missing.sed a.txt',
    "sed 's/a/b/e' a.txt",
    "sed -e '1e rm x' a.txt",
    "sed '/x/e' a.txt",
    'split --filter="cat > /home/u/\\$FILE" a.txt',
    "split --filter='git push -f' a.txt",
    "split --filter='gzip > $FILE.gz' a.txt", // $FILE is a value the guard cannot place
    'sqlite3 x.db <<EOF\n.output /home/u/x\nselect 1;\nEOF',
    'echo ".shell rm x" | sqlite3 x.db',
    'sqlite3 x.db < in.sql',
    "sqlite3 x.db '.shell rm x'",
    "sqlite3 x.db -cmd '.system rm x' 'select 1'",
    'sqlite3 -init init.sql x.db "select 1"',
  ]) {
    assert.equal(await allowed(command, withFiles), false, command);
  }
  for (const command of [
    `awk '{ print $1 "|" $2 }' a.txt`,
    `awk '$1 ~ /a|b/ { print "x" }' a.txt`,
    `awk '{ print $1 || $2 }' a.txt`,
    'awk -f ok.awk a.txt',
    'sed -f ok.sed a.txt',
    "sed -n 's/a/b/w /tmp/out' a.txt",
    "sed 's/a/b/' a.txt",
    "sed 's/x/y/g;s/a/b/p' a.txt",
    'split -l 10 a.txt part-',
    "sqlite3 x.db 'select 1'",
    'sqlite3 -version',
  ]) {
    assert.equal(await allowed(command, withFiles), true, command);
  }
});

const LOTS = '{,}'.repeat(12);

test('guard: a brace list too long to expand is refused wherever it stands: a path, an option, the command itself', async () => {
  for (const command of [
    `rm -rf ${LOTS}{x,/home/u}`,
    `chmod 777 ${LOTS}{x,/home/u/.ssh}`,
    `cp /dev/null ${LOTS}{x,/home/u/.bashrc}`,
    `echo hi > ${LOTS}{x,/home/u/.bashrc}`,
    // What it becomes may be an option that writes, deletes or runs: the word as written shows none.
    `sed ${LOTS}{-i,-i} s/a/b/ /home/u/.bashrc`,
    `find /home/u/d ${LOTS}{-delete,-delete}`,
    `gawk ${LOTS}{-iinplace,-iinplace} '{print}' /home/u/.bashrc`,
    `sort ${LOTS}{-o/home/u/x,-o/home/u/x} src/x`,
    `perl ${LOTS}{-pi,-pi} -e s/a/b/ /home/u/.bashrc`,
    `${LOTS}{rm,x} -rf /home/u`,
    `echo ${LOTS}{x,y}`,
  ]) assert.equal(await allowed(command), false, command);
  assert.equal(await allowed('rm -rf {a,b}{c,d}'), true, 'a list within the limit is read as the shell expands it');
});
