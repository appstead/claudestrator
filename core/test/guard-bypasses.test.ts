// What an agent's command line must not get past the guard with, however its arguments are spelled.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { guardBash, inGitMetadata, type GuardContext } from '../src/guard';

const policy = { draftPrsOnly: true, forbidAiAttribution: false, sandbox: true, localPorts: false, network: [], writable: [], checkEnv: [], protectedChanges: 'ask' as const, autoWiden: false };
const agent: GuardContext = { policy, cwd: '/ws/api', workspace: '/ws', home: '/home/u', isRepoRoot: async (d) => d === '/ws/api' || d === '/ws/web', readFile: async () => null, writeRoots: ['/ws/api'] };

async function expect({ refused, allowed }: { refused: string[]; allowed: string[] }): Promise<void> {
  for (const command of refused) assert.equal((await guardBash(command, agent)).allow, false, `should be refused: ${command}`);
  for (const command of allowed) assert.equal((await guardBash(command, agent)).allow, true, `should be allowed: ${command}`);
}

test('guard: gh api and glab api write whatever way their short flags are spelled', async () => {
  await expect({
    refused: [
      'gh api -X=DELETE repos/o/r',
      'gh api -iXDELETE repos/o/r',
      'gh api -iX DELETE repos/o/r',
      'gh api -if title=x repos/o/r/issues',
      'gh api -iFtitle=x repos/o/r/issues',
      'gh api graphql -iF query=@q.graphql',
      'gh api graphql -X GET -f query=mutation',
      'gh api --method DELETE repos/o/r',
      'glab api -X=DELETE projects/1',
      'glab api -iXPOST projects/1/issues',
    ],
    allowed: ['gh api repos/o/r', 'gh api -X GET repos/o/r/pulls', 'gh api -i repos/o/r', 'gh api -X GET -f per_page=100 repos/o/r/pulls', 'gh api -H Accept:x repos/o/r', 'glab api projects/1'],
  });
});

test('guard: git, gh and glab take no subcommand or option an agent hands them through xargs or parallel', async () => {
  await expect({
    refused: [
      'echo push | xargs git',
      'printf push | xargs -0 git',
      'xargs -a f git',
      'echo -f main HEAD | xargs git branch',
      'echo origin main:main | xargs git fetch',
      'echo set-url origin x | xargs git remote',
      'echo -X DELETE r | xargs gh api',
      'echo push | parallel git',
      'ls | xargs -I{} git {}',
      'ls | xargs -I{} git branch {}',
      'ls | xargs -I{} git log {} -- x',
      'echo -X DELETE | xargs glab api',
    ],
    allowed: ['ls | xargs -I{} git log -- {}', 'git ls-files | xargs -I % git log -1 -- %', 'ls | parallel git log -- {}', 'ls | xargs -n 1 echo'],
  });
});

test('guard: git apply writes from the folder it runs in, never into .git; git is not pointed at other metadata', async () => {
  await expect({
    refused: [
      'git -C .git apply x.patch',
      'cd .git && git apply ../x.patch',
      'git -C /ws/api/.git apply x.patch',
      'git -C /ws/web apply x.patch',
      'git --git-dir=/ws/web/.git status',
      'git --git-dir /ws/web/.git log',
      'git --work-tree=/ws/web status',
      'git --work-tree /ws/web diff',
    ],
    allowed: ['git apply x.patch', 'git -C /ws/api apply --directory src x.patch', 'git -C /ws/api status', 'git -C /ws/web apply --check x.patch', 'git apply --stat x.patch'],
  });
  const reviewer = { ...agent, writeRoots: [] };
  assert.equal((await guardBash('git apply --check x.patch', reviewer)).allow, true, 'a check writes nothing');
  assert.equal((await guardBash('git apply x.patch', reviewer)).allow, false, 'a stage that writes nothing applies nothing');
});

test('guard: git metadata is found by its short and stream names, as Windows opens it', () => {
  for (const p of ['C:\\ws\\api\\GIT~1\\hooks\\pre-push', 'C:\\ws\\api\\.git::$INDEX_ALLOCATION\\hooks\\x', '/ws/api/.git:$DATA', 'C:\\ws\\api\\.GIT. \\config', '/ws/api/.git/hooks']) assert.equal(inGitMetadata(p), true, p);
  for (const p of ['C:\\ws\\api\\src\\git.ts', '/ws/api/.github/workflows/ci.yml', '/ws/api/.gitignore', 'C:\\ws\\api']) assert.equal(inGitMetadata(p), false, p);
});

test('guard: a wrapper hides no command behind a cluster of its short options or a prefix of a long one', async () => {
  await expect({
    refused: [
      "env -iS 'git push origin main'",
      "env -iS 'git reset --hard HEAD~5'",
      "env -iS 'rm -rf /Users/u'",
      "env -iS 'security find-generic-password -w -s x'",
      "env -vS'git push origin main'",
      "env --split-str='git push'",
      "env --split 'git push'",
      "script --comm='git push' /dev/null",
      "flock --comm='git push' /tmp/l",
      "npx --cal='git push'",
      'sudo -uroot git push origin main',
      'timeout --sig KILL 5 git push origin main',
      'stdbuf --output L git push origin main',
      'xargs --made-up-option git push',
      'timeout 5',
      'sudo -u root',
    ],
    allowed: [
      'env -i git status',
      "env -S 'git status'",
      "env -iS 'git status'",
      'env -u HOME git log',
      'env - git status',
      'timeout -s9 5 git status',
      'timeout --preserve-status 5 git status',
      'xargs --no-run-if-empty -n1 echo < list',
      'npx --yes prettier --check .',
      'timeout --help',
    ],
  });
});

test('guard: the text of a here-document is data, and what follows it is a command', async () => {
  await expect({
    refused: [
      "cat > a.md <<'EOF'\ndon't\nEOF\ngit push -f origin main",
      "cat > a.md <<\\EOF\ndon't\nEOF\ngit push -f origin main",
      "cat <<'EOF' > a.md\nHe said \"hi\nEOF\ntee /home/u/.zshrc",
      "cat <<-'EOF'\n\tdon't\n\tEOF\ngit push",
      "cat <<A <<'B'\nA\nx'\nB\ngit push",
      'cat <<A; git push\nA',
      "cat <<'EOF' && git push\nx\nEOF",
      // Without quotes the shell runs what is in $(…) and backquotes.
      'cat <<EOF\n$(git push -f)\nEOF',
      'cat <<EOF\n`git push -f`\nEOF',
      'cat <<EOF\ndon\'t "\n$(git push -f)\nEOF',
      'cat > src/a.txt <<EOF\n$(rm -rf ~/x)\nEOF',
      "bash -c 'cat <<X\n$(git push)\nX'",
      'cat <<EOF\n$(cat <<X\n$(git push)\nX\n)\nEOF',
      // A shell reads its commands from it.
      'bash <<EOF\ngit push\nEOF',
      "bash << 'EOF'\nls\nEOF",
      'sqlite3 x.db <<EOF\n.shell ls\nEOF',
      // Not here-documents.
      'true # <<X\ngit push -f origin main',
      'echo $((1 << n))\ngit push -f',
      'echo "a\n<<EOF\n"\ngit push -f origin main',
      "echo $((1 # ')) ; git push #'",
      // Where it ends the guard cannot tell.
      "echo 'a\ngit push",
      '((1 << n))\ngit push',
    ],
    allowed: [
      "cat > README.md <<'EOF'\ngit push origin main\nEOF",
      'cat > README.md <<"EOF"\nnpm publish\nEOF',
      "cat > a.md <<'EOF'\n* item\nEOF",
      "cat > .env.example <<'EOF'\n${X}\nEOF",
      "cat > a.md <<'EOF'\n[link](http://x) `code` $(date)\nEOF",
      "cat > src/a.sh <<'EOF'\ncase x in\n*) ;;\nesac\nEOF",
      "cat <<\\EOF > src/a\nit's git push docs\nEOF",
      "cat <<-EOF\n\tdon't\n\tEOF\nls",
      "cat <<A <<'B'\ngit push\nA\ngit push\nB\nls",
      'cat <<EOF\n\\$(git push) \\`git push\\`\nEOF',
      'cat <<EOF\ngit push\nEOF',
      "echo \"$(cat <<'EOF'\nit's git push\nEOF\n)\"",
      'python3 - <<EOF\nprint(1)\nEOF',
      'echo $((1<<3))',
      'x=$((1 << n)); echo $x',
    ],
  });
});

test('guard: a line break in a word, a quoted operator or a redirection with no space hides no command', async () => {
  await expect({
    refused: [
      'r\\\nm -rf /home/u/x',
      'npm publi\\\nsh',
      "rm -rf '>' /home/u/x",
      "rm -r -- '>' /home/u",
      "touch '>' /home/u/.zshrc",
      "cp -r '>' /home/u/x",
      'git</dev/null push -f origin main',
      'git>/tmp/o push -f origin main',
      'npm>/tmp/o publish',
      'rm</dev/null -rf /home/u/x',
      "bash -c 'git</dev/null push'",
      'echo x <>.git/config',
      'cat x 1<>.git/config',
      'echo x {fd}>.git/config',
    ],
    allowed: ["echo '>' x", 'echo "a > /home/u/x"', 'npm test>/tmp/o 2>&1', 'ls 2>/dev/null', 'diff <(ls a) <(ls b)', 'npm test \\\n  --silent'],
  });
});

test("guard: the patterns of a case are not commands, its branches' are", async () => {
  await expect({
    refused: ['case x in x) git push;; esac', 'case x in (x) git push;; esac', 'case x\nin (x) git push;; esac', 'case $1 in\n a) ls;;\n *) git push;;\nesac', 'case x in *) ls;; esac; git push', 'case x in a|*) ;; esac\ngit push', 'case $(git push) in *) ;; esac'],
    allowed: ['case $1 in\n start) echo a;;\n *) echo b;;\nesac', 'case "$1" in a|b) echo a;; *) echo b;; esac', 'if true; then case $1 in [a-z]*) ls;; esac; fi'],
  });
});

test('guard: a long command line is judged in time that grows with its length', async () => {
  const started = Date.now();
  assert.equal((await guardBash(`echo ${'x >a '.repeat(8000)}`, agent)).allow, true);
  assert.equal((await guardBash(`${'cat <<A\n$(echo '.repeat(3000)}x`, agent)).allow, false);
  await guardBash('cat <<A '.repeat(8000), agent);
  await guardBash(`case ${'in '.repeat(20_000)}`, agent);
  assert.ok(Date.now() - started < 5_000);
});

const caseless = process.platform === 'darwin' || process.platform === 'win32';

test('guard: a command is known in any case where the file system finds it in any', async () => {
  const commands = ['GIT push -f origin main', 'RM -rf /home/u/x', '/bin/RM -rf /home/u/x', 'NPM publish', 'TEE /home/u/.zshrc', '/usr/bin/SECURITY find-generic-password -w', 'TIMEOUT 5 git push'];
  if (caseless) await expect({ refused: commands, allowed: ['GIT status', 'LS'] });
  // The shell's own cd is known by that name alone: another program moves nothing.
  const readsOnly = { ...agent, writeRoots: [] };
  for (const command of ['/usr/bin/cd /tmp && touch x', 'CD /tmp && touch x']) assert.equal((await guardBash(command, readsOnly)).allow, false, command);
  assert.equal((await guardBash('cd /tmp && touch x', readsOnly)).allow, true);
});

test('guard: the command line a shell is given is found past the options after -c', async () => {
  await expect({
    refused: [
      'bash -c -- "git push"',
      "sh -c -- 'rm -rf /home/u/x'",
      'bash -c -e "git push"',
      'bash -c "git push" --version',
      'bash -c -o pipefail "git push"',
      'bash -eo pipefail -c "git push"',
      'zsh -c -oerrexit "git push"',
      'zsh --emulate sh -c "git push"',
      'fish --command "git push"',
      'fish --command="git push"',
      "fish -C 'git push'",
    ],
    allowed: ['bash -c -- "git status"', 'bash -c -e "npm test"', 'bash -c \'echo "$0"\' "git push"', 'bash -eo pipefail -c "npm test | tail -5"', 'bash --norc scripts/x.sh', 'fish --command "git status"'],
  });
});

test("guard: git's environment is not set for what runs git later, nor its programs run by path", async () => {
  await expect({
    refused: [
      'GIT_EXTERNAL_DIFF=/tmp/x bash -c "git diff"',
      'env GIT_EXTERNAL_DIFF=/tmp/x bash -c "git diff"',
      'GIT_CONFIG_PARAMETERS=x sh -c "git log"',
      'GIT_EXTERNAL_DIFF=/tmp/x eval git diff',
      'GIT_EXTERNAL_DIFF=/tmp/x npm exec git diff',
      'GIT_DIR=/x; git status',
      'set -a; GIT_EXTERNAL_DIFF=/tmp/x; git diff',
      '/usr/libexec/git-core/git-push -f',
      'git-push',
      'GIT_DIR=/x git-status',
    ],
    allowed: ['GIT_PAGER=cat bash -c "git log"', 'GIT_CONFIG_GLOBAL=/dev/null npm test', 'FOO=1; git status', '/usr/libexec/git-core/git-status', './scripts/git-hooks.sh'],
  });
});

test('guard: a pattern does not hide the path a command writes', async () => {
  const ctx: GuardContext = { ...agent, protect: ['/ws/.claudestrator'], runsOutside: ['/ws/api/.claude', '/ws/api/.husky/_', '/ws/api/CLAUDE.local.md'] };
  const refused = [
    'echo x > .gi[t]/config',
    'echo x > .g*t/config',
    'echo x > .gi?/hooks/x',
    'echo x > sub/.gi[t]/config',
    'tee .gi?/config',
    'sed -i s/a/b/ .gi?/config',
    'cp x .cl*/settings.json',
    'cp /tmp/h .husk[y]/_/pre-commit',
    'cp /tmp/h CLAUDE.loc*.md',
    'echo x > *.local.md',
    'echo x > ../.claudestr*/config.yaml',
    'ln .gi[t]/config x',
    'echo x > ~root/x',
    'rm --rec -f /home/u/x',
  ];
  for (const command of refused) assert.equal((await guardBash(command, ctx)).allow, false, `should be refused: ${command}`);
  const allowed = ['rm -f src/*.log', 'chmod +x scripts/*.sh', 'sed -i s/a/b/ *.md', 'sed -i s/a/b/ docs/*.md', 'touch "app/[id]/page.tsx"', 'rm -f .eslintrc*', 'cp src/*.ts lib/', "echo x > '.env.[a]'"];
  for (const command of allowed) assert.equal((await guardBash(command, ctx)).allow, true, `should be allowed: ${command}`);
  const started = Date.now();
  await guardBash(`echo x > ${'*'.repeat(5000)}.gi[t]/config`, ctx);
  assert.ok(Date.now() - started < 5_000);
});

test('guard: many cd in one command line are judged in as many steps, and a folder lost track of is not written in', async () => {
  const started = Date.now();
  const packages = Array.from({ length: 200 }, (_, n) => `cd packages/p${n}\nnpm test\ncd ../..`).join('\n');
  const pushes = 'pushd a\npopd\n'.repeat(300);
  await expect({
    refused: [`${packages}\ngit push`, `${packages}\ntouch x`, `${packages}\nrm -rf dist`, `${pushes}\ntouch ../x`],
    allowed: [packages, 'cd src; touch a; cd /ws/api/lib; touch b', `${packages}\ncd /ws/api && touch x`],
  });
  assert.ok(Date.now() - started < 10_000);
});

test('guard: listing tags and naming the repository first are only reading', async () => {
  await expect({
    refused: ['git tag v1', 'git tag -d v1', 'git tag -a v1 -m x', 'git tag -f v1', 'git tag --sort=x v1', 'git tag --format -l v1', 'git tag -- v1', 'git tag --del v1', 'gh -R o/r pr merge 5', 'gh pr --repo view merge 5', 'gh pr -R o/r merge 5', 'gh -R pr view merge', 'gh -R o/r auth token', 'glab -R o/r mr merge 5'],
    allowed: ['git tag', 'git tag -l', "git tag --list 'v*'", 'git tag -n5', 'git tag --sort=-creatordate', 'git tag --contains HEAD', 'git tag --points-at HEAD', "git tag -l --format '%(refname)'", 'gh -R o/r pr view 5', 'gh --repo=o/r pr view 5', 'gh pr -R o/r view 5', 'glab -R o/r mr view 5'],
  });
});
