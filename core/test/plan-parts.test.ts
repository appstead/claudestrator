// The plan's question shows a card per repo (page/plan.ts): read from the planner's Markdown, and left whole when it is
// not in the sections it was asked for. It runs here as the page runs it, on a `window` of its own.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

interface Parts {
  summary: string;
  repos: { name: string; intro: string; steps: string[]; after: string }[];
  rest: string;
}
const page: { planParts?: (text: string, repos: readonly string[]) => Parts | null } = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'page', 'plan.js'), 'utf8'), { window: page });
const parts = (text: string, repos: string[]): Parts | null => JSON.parse(JSON.stringify(page.planParts!(text, repos))) as Parts | null;

const PLAN = `# Guest checkout

## Summary
Skip the account step.

## Changes by repo
### api
Behind a flag.
1. Add \`guest\` to the session
   - nullable
   - no index
2. Return it:
   \`\`\`ts
   ## not a heading
   - not a step
   \`\`\`

Deploy it first.

### \`Web\`
- Hide the step

### Contracts
The session has \`guest\`.

## Test plan
- api: unit
`;

test('plan parts: a card per repo with its steps, the summary over them and the rest under, without its title', () => {
  const p = parts(PLAN, ['api', 'web'])!;
  assert.equal(p.summary, 'Skip the account step.');
  assert.deepEqual(p.repos.map((r) => r.name), ['api', 'web'], 'named as the workspace names them');
  assert.equal(p.repos[0]!.intro, 'Behind a flag.');
  assert.deepEqual(p.repos[0]!.steps, ['Add `guest` to the session\n- nullable\n- no index', 'Return it:\n```ts\n## not a heading\n- not a step\n```']);
  assert.equal(p.repos[0]!.after, 'Deploy it first.');
  assert.deepEqual(p.repos[1]!.steps, ['Hide the step']);
  assert.match(p.rest, /^### Contracts\nThe session has `guest`\.\n+## Test plan\n- api: unit$/);
});

test('plan parts: a plan in another shape is shown whole', () => {
  assert.equal(parts(PLAN, ['api', 'mailer']), null, 'a repo with no section');
  assert.equal(parts('Just do it.', ['api']), null);
  assert.equal(parts('## Changes\n### api\n- x', ['api']), null, 'no summary');
  assert.equal(parts('## Summary\nx\n\n## Changes\n- api: x', ['api']), null);
});

test('plan parts: nothing the planner wrote is lost', () => {
  const p = parts(PLAN, ['api', 'web'])!;
  const shown = JSON.stringify(p);
  for (const word of ['Skip the account', 'Behind a flag', 'nullable', 'not a step', 'Deploy it first', 'Hide the step', 'Contracts', 'Test plan']) assert.ok(shown.includes(word), word);
});
