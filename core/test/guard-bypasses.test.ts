// What an agent's command line must not get past the guard with, however its arguments are spelled.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { guardBash, type GuardContext } from '../src/guard';

const policy = { protectedBranches: ['main'], draftPrsOnly: true, forbidAiAttribution: false, allowNoVerify: false, sandbox: true, localPorts: false, network: [], writable: [], checkEnv: [], protectedChanges: 'ask' as const };
const agent: GuardContext = { policy, cwd: '/ws/api', workspace: '/ws', home: '/home/u', agent: true, task: { taskId: 'T', canPush: false }, branchOf: async () => 'feat/x', isRepoRoot: async (d) => d === '/ws/api' || d === '/ws/web', readFile: async () => null, writeRoots: ['/ws/api'] };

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
