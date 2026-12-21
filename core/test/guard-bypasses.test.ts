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
