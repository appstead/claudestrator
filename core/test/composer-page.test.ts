// The composer (page/home.ts): the scenario a start asks for, and the previews that suggest one.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { pageViews } from './helpers/page-view';

interface Composer {
  detected: string | null;
  scenario(): string;
  preview(): void;
  start(): Promise<void>;
}

function composer(answers: Record<string, unknown> = {}, call?: (method: string, params: unknown) => Promise<unknown>) {
  const draft = { text: 'audit the api', auto: false, no: [], key: '', effort: {}, model: {}, scenario: '', base: '', group: '', instructions: [], repos: [] };
  const S = { overview: { health: { checking: true } }, route: { name: 'home' }, draft };
  const { views, asked, regions } = pageViews('home.js', {
    S,
    answers,
    shell: {
      ...(call && { call }),
      SCENARIO_INFO: { deliver: {}, readiness: {}, audit: {} },
      okConfig: () => ({ agents: [], custom: [], groups: [], instructions: [], repos: [], removedScenarios: [] }),
      debounce: (_key: string, fn: () => unknown) => void fn(),
      emptyDraft: () => draft,
      $: () => ({ disabled: false, classList: { add() {}, remove() {} } }),
    },
  });
  return { home: views.home as unknown as Composer, draft, asked, regions };
}

test('composer: a start names a scenario only when you picked one; else the engine reads it in the words it gets', async () => {
  const { home, draft, asked } = composer({ start: null });
  // The last preview was of other words.
  home.detected = 'audit';
  draft.text = 'Fix the login page';
  assert.equal(home.scenario(), 'audit', 'what the composer still shows');
  await home.start();
  draft.scenario = 'readiness';
  await home.start();
  draft.scenario = 'gone';
  await home.start();
  assert.deepEqual(asked.filter(([m]) => m === 'start').map(([, p]) => (p as { scenario?: string }).scenario), [undefined, 'readiness', undefined]);
});

test('composer: the answer to an older preview is not drawn over a newer one', async () => {
  const waiting: ((p: object) => void)[] = [];
  const { home, regions } = composer({}, () => new Promise((resolve) => void waiting.push(resolve)));
  const preview = (scenarioName: string) => ({ ok: true, scenarioDetected: scenarioName !== 'deliver', scenarioName, scenario: scenarioName, taskId: scenarioName, source: { kind: 'text' }, warnings: [], outline: [] });
  home.preview();
  home.preview();
  waiting[1]!(preview('deliver'));
  await new Promise((r) => setImmediate(r));
  assert.match(regions.detect!, />deliver</);
  waiting[0]!(preview('audit'));
  await new Promise((r) => setImmediate(r));
  assert.equal(home.detected, null);
  assert.match(regions.detect!, />deliver</);
});
