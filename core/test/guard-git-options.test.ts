// What the guard holds an agent's git options to: git takes abbreviations of long options.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { guardBash } from '../src/guard';
import type { GuardContext } from '../src/guard';

const policy = { protectedBranches: ['main'], draftPrsOnly: true, forbidAiAttribution: true, allowNoVerify: false, sandbox: true, localPorts: false, network: [], writable: [], checkEnv: [], protectedChanges: 'ask' as const };
/** An agent working in /ws/api, the root of its repository. */
const ctx = (extra: Partial<GuardContext> = {}): GuardContext => ({ policy, cwd: '/ws/api', workspace: '/ws', home: '/home/u', agent: true, task: { taskId: 'T', canPush: false }, writeRoots: ['/ws/api'], branchOf: async () => 'feat/x', isRepoRoot: async (d) => d === '/ws/api', readFile: async () => null, ...extra });

async function verdictOf(command: string): Promise<string> {
  const verdict = await guardBash(command, ctx());
  return verdict.allow ? 'allowed' : verdict.reason;
}

test('guard: git options are refused by any prefix git accepts, not only by their whole name', async () => {
  for (const command of [
    `git ls-remote --upl='sh -c "id>/tmp/p"' .`,
    'git ls-remote --upload=sh .',
    'git fetch --receive=sh origin',
    'git log --outpu=/ws/api/x',
    'git log --output=/tmp/x',
    'git show --out=/tmp/x HEAD',
    'git grep --open-files=sh foo',
    'git grep --open-files-in-pager=sh foo',
    'git grep -nOsh foo',
    'git diff --ext-d',
    'git diff --ext-diff',
  ]) {
    assert.match(await verdictOf(command), /runs a program or writes a file/, command);
  }
  for (const command of ['git diff --no-ext-diff', 'git log --oneline --output-indicator-new=+', 'git diff --stat -- src', 'git grep -n --exclude-standard foo', 'git ls-remote --heads origin', 'git log --format=%h']) {
    assert.equal(await verdictOf(command), 'allowed', command);
  }
});


test("guard: git's own program folder, a pager that runs a shell, and glab's token commands are refused", async () => {
  for (const [command, why] of [
    ['git --exec-path=/tmp/x fetch', /Claudestrator owns git/],
    ['git --exec-path /tmp/x fetch', /Claudestrator owns git/],
    ['GIT_PAGER="sh -c x" git log', /git's environment \(GIT_PAGER\)/],
    ['PAGER="sh -c x" git log', /git's environment \(PAGER\)/],
    ['glab token list', /glab token: it can print your GitLab token/],
    ['glab config view', /glab config: it can print your GitLab token/],
    ['glab config get token', /glab config: it can print your GitLab token/],
  ] as const) {
    assert.match(await verdictOf(command), why, command);
  }
  for (const command of ['GIT_PAGER=cat git log', 'PAGER=less git log', 'glab mr view 7']) assert.equal(await verdictOf(command), 'allowed', command);
});
