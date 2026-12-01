// What the engine keeps right when things go wrong around it: a budget shared by a group, a comment that cannot be
// posted, Stop with several things running, a run whose end fails to let go, a question asked by one member of a group.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { CLI_FLAGS, harness, workspace } from './helpers/e2e';

test('engine: the members of a Parallel share what is left of the budget, not each spend all of it', async () => {
  const ws = workspace(['api'], `limits: { budgetUsd: 1 }
agents:
  security: { extends: reviewer, description: Security only }
scenarios:
  review:
    label: Review
    agents:
      - parallel: [reviewer, security]
`);
  const h = await harness(ws, { FAKE_REPOS: 'api' }, { flags: [...CLI_FLAGS, '--max-budget-usd'] });
  try {
    const { taskId } = await h.engine.start({ text: 'Review the feature', scenario: 'review' });
    await h.engine.svc.record(taskId, { type: 'agent_stopped', agent: 'intake', payload: { sessionId: 's-0', costUsd: 0.2, turns: 1 } });
    await h.engine.run(taskId);
    const budgets = h
      .calls()
      .filter((c) => c.args.includes('--max-budget-usd'))
      .map((c) => c.args[c.args.indexOf('--max-budget-usd') + 1]);
    assert.deepEqual(budgets, ['0.40', '0.40'], 'the $0.80 left, halved');
  } finally {
    h.hooks.dispose();
  }
});
