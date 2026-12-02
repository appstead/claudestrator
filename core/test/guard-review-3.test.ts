// Ways round the guard that a third review found, each checked on the real tools (GNU sed, gawk, mawk, the one-true-awk,
// BusyBox, macOS's sed and awk), and the everyday commands it refused by mistake.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { guardBash } from '../src/guard';
import type { GuardContext } from '../src/guard';
import { commandName } from '../src/shell';

const policy = { protectedBranches: ['main'], draftPrsOnly: true, forbidAiAttribution: true, allowNoVerify: false, sandbox: true, localPorts: false, network: [], writable: [], checkEnv: [], protectedChanges: 'ask' as const };
/** An agent working in /ws/api, the only folder it writes; what `readFile` returns is the script a command names. */
const ctx = (extra: Partial<GuardContext> = {}): GuardContext => ({ policy, cwd: '/ws/api', workspace: '/ws', home: '/home/u', agent: true, task: { taskId: 'T', canPush: false }, writeRoots: ['/ws/api'], branchOf: async () => 'feat/x', isRepoRoot: async (d) => d === '/ws/api', readFile: async () => null, ...extra });
const allowed = async (command: string, c = ctx()): Promise<boolean> => (await guardBash(command, c)).allow;
const script = (text: string): GuardContext => ctx({ readFile: async () => text });

test('guard: every awk stops reading options at the program, so a -e or -f after it is an operand and the program is still read', async () => {
  const c = script('BEGIN{}');
  for (const command of [
    `awk 'BEGIN{print "x" > "/home/u/.bashrc"}' -e 'BEGIN{}'`,
    `awk 'BEGIN{print "x" > "/home/u/.bashrc"}' --source 'BEGIN{}'`,
    `gawk 'BEGIN{system("touch /home/u/x")}' -f ok.awk`,
    `env awk 'BEGIN{print 1 > "/home/u/x"}' -e 1`,
    `busybox awk 'BEGIN{print 1 > "/home/u/x"}' -f ok.awk`,
  ]) assert.equal(await allowed(command, c), false, command);
  for (const command of [`awk '{print}' 'BEGIN{}'`, `awk -F: '{print $1}' src/x -`, `original-awk -safe '{print}' src/x`]) assert.equal(await allowed(command, c), true, command);
});

test('guard: a / in a bracket expression of a sed regex does not end it, as every sed reads it', async () => {
  for (const command of [`sed -n '/[/]/p;w ../x' src/x`, `sed -n '/a[/]b/w ../x' src/x`, `sed -n '/[/]/w /ws/x' src/x`, `sed -n '/[/]/p\nw ../x' src/x`, `sed -n '/[[:alpha:]/]/w ../x' src/x`]) {
    assert.equal(await allowed(command), false, command);
  }
  for (const command of [`sed -n '/[/]/p' src/x`, `sed 's/[/]/_/g' src/x`, `sed -i 's#[/]#_#g' src/x`]) assert.equal(await allowed(command), true, command);
});

test("guard: sed is read also as BSD's (macOS) and POSIXLY_CORRECT's, which stop at the script and take -i's suffix apart", async () => {
  for (const command of [`sed 's/h/H/w ../y' -e src/x`, `POSIXLY_CORRECT=1 sed 's/h/H/w ../y' -e src/x`, `sed -i .bak 's/x/y/w /home/u/z' src/x`]) {
    assert.equal(await allowed(command), false, command);
  }
  for (const command of [`sed -i .bak 's/x/y/' src/x`, `sed -i '' -e 's/a/b/' src/x`, `sed 's/a/b/' -i src/x`, `sed -E -i '' 's/(a|b)/c/' src/x`]) assert.equal(await allowed(command), true, command);
});

test("guard: GNU's tools under Homebrew's g names (gsed, gcp, gtimeout, gfind) are the tools they are", async () => {
  assert.equal(commandName('/opt/homebrew/bin/gsed'), 'sed');
  for (const [word, name] of [['gzip', 'gzip'], ['gunzip', 'gunzip'], ['gpg', 'gpg'], ['gawk', 'gawk'], ['git', 'git'], ['grep', 'grep']]) assert.equal(commandName(word!), name, word);
  for (const command of [
    'gsed -i s/a/b/ /home/u/.bashrc',
    `gsed 'e touch /home/u/x' src/x`,
    'gcp x /home/u/.bashrc',
    'grm -rf /home/u',
    'gfind /home/u -delete',
    'gtimeout 5 git push origin main',
    'genv git push --force origin main',
    'gnohup cp x /home/u/x',
    'gxargs cp -t /home/u < list',
  ]) assert.equal(await allowed(command), false, command);
  assert.equal(await allowed('gsed -i s/a/b/ src/x'), true);
});

test('guard: what runs a command (arch, xcrun, a debugger, nix-shell --run) is followed, and what runs it as another user or elsewhere is refused', async () => {
  for (const wrapper of ['arch -arm64', 'xcrun', 'valgrind --leak-check=full', 'faketime 2020-01-01', 'proxychains4 -f p.conf', 'torsocks', 'firejail --quiet', 'dbus-run-session', 'catchsegv', 'dtruss -f', 'gdb -q --args', 'lldb --', 'su u -c', 'runuser -u u --', 'nsenter -t 1 -m', 'unshare -r', 'systemd-run --user']) {
    assert.equal(await allowed(`${wrapper} git push origin main`), false, wrapper);
  }
  assert.equal(await allowed(`nix-shell -p git --run 'git push origin main'`), false);
  for (const command of ['arch -arm64 npm test', 'xcrun --show-sdk-path', 'gdb -batch ./a.out', 'valgrind ./a.out']) assert.equal(await allowed(command), true, command);
});

test('guard: a script file of -f that includes inplace rewrites what find -exec and xargs give it', async () => {
  const c = script('@include "inplace"\n{print}');
  for (const command of ['find /home/u -name x -exec gawk -f p.awk {} +', 'find /home/u -name x | xargs gawk -f p.awk']) assert.equal(await allowed(command, c), false, command);
  assert.equal(await allowed('find src -name x -exec gawk -f p.awk {} +', c), true);
});

test('guard: a script file is refused when the line writes it however it is named, or writes the folder it is in', async () => {
  const c = script('p');
  for (const command of [
    `printf 'w ../x\\n' > "fix"".sed"; sed -f fix.sed src/x`,
    `printf 'w ../x\\n' > fix.se[d]; sed -f fix.sed src/x`,
    'cp evil.txt fix.se?; awk -f fix.sed src/x',
    'cp -r evil/. . && sed -f fix.sed src/x',
    'tar xf evil.tar; awk -f fix.awk src/x',
    'cd sub && tar xf ../evil.tar && sed -f fix.sed x',
  ]) assert.equal(await allowed(command, c), false, command);
  for (const command of ['cd tools && awk -f t data', 'awk -f report.awk log.txt > report.awk.out', 'mkdir -p out && awk -f x.awk data > out/r.txt', 'sed -f fix.sed src/x | sort']) {
    assert.equal(await allowed(command, c), true, command);
  }
});

test('guard: awk programs it refused by mistake: a string that says system (, a regex with [/] and |, a filter with -t/', async () => {
  for (const command of [
    `awk 'BEGIN{print "see system (docs)"}'`,
    `awk '$0 ~ /a[/]b|c/ {print}' src/x`,
    'grep -rl foo src | sort -t/ -k2 | xargs sed -i s/a/b/',
    'grep -rl foo src | sort -t: -k2 | xargs sed -i s/a/b/',
  ]) assert.equal(await allowed(command), true, command);
  for (const command of [`awk 'BEGIN{system ("x")}'`, `awk '/system(/'`, `awk '/[/]/ {print | "sh"}' src/x`, 'grep -rl foo src | sort -o/home/u/x | xargs sed -i s/a/b/']) {
    assert.equal(await allowed(command), false, command);
  }
});

test('guard: a long awk or sed program is read in time that grows with it, not with its square', async () => {
  for (const command of [`awk '/[${'[:'.repeat(80000)}/' src/x`, `awk '{${'print('.repeat(30000)}}' src/x`, `sed '/${'['.repeat(160000)}/p' src/x`, `sed '/[${'[:'.repeat(80000)}/p' src/x`]) {
    const started = Date.now();
    await guardBash(command, ctx());
    assert.ok(Date.now() - started < 2000, `${command.slice(0, 20)}… took ${Date.now() - started} ms`);
  }
});
