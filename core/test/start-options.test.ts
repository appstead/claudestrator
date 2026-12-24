// What a task may be started with besides its words: the only repos it may change, a model per agent, attached files.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as view from '../src/view';
import { attachments, writeAttachments } from '../src/attachments';
import { harness, runTask, text, workspace } from './helpers/e2e';

const b64 = (s: string) => Buffer.from(s).toString('base64');

test('attachments: names are made safe and told apart; an empty one, a large one and too many are errors', async () => {
  const kept = attachments([
    { name: 'C:\\shots\\gift card.PNG', data: b64('1') },
    { name: '../../etc/passwd', data: b64('2') },
    { name: 'gift-card.png', data: b64('3') },
    { name: '.env', data: b64('4') },
    { name: 'знімок екрана.png', data: b64('5') },
  ]);
  assert.deepEqual(kept.map((f) => f.path), ['files/gift-card.PNG', 'files/passwd', 'files/gift-card-2.png', 'files/env', 'files/знімок-екрана.png']);
  assert.throws(() => attachments([{ name: 'a.txt', data: '' }]), /a\.txt is empty/);
  assert.throws(() => attachments([{ name: 'big.log', data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') }]), /big\.log is larger than 10 MB/);
  assert.throws(() => attachments(Array.from({ length: 11 }, (_, i) => ({ name: `${i}.txt`, data: b64('x') }))), /at most 10 files/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-files-'));
  await writeAttachments(dir, kept);
  assert.equal(fs.readFileSync(path.join(dir, 'files/gift-card-2.png'), 'utf8'), '3');
});

test('engine: a task limited to some repos has a planner told so and a plan for another refused; its files and models reach the agents', async () => {
  const ws = workspace(['api', 'web'], 'pipeline: [planner, developer]\nrepos:\n  api: {}\n  web: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PLAN_REPOS_FIRST: 'web' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add gift cards', auto: true, repos: ['api'], model: { developer: 'haiku' }, files: [{ name: 'card.png', data: b64('png') }] });
    const made = await h.engine.svc.state(taskId);
    assert.deepEqual([made.knownRepos, made.files, made.model], [['api'], ['files/card.png'], { developer: 'haiku' }]);
    assert.equal(fs.readFileSync(path.join(h.engine.svc.dir(taskId), 'files/card.png'), 'utf8'), 'png');

    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint?.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
    assert.deepEqual(s.repos.map((r) => r.name), ['api']);
    const key = (await view.detail(h.engine, taskId)).steps.find((st) => st.agent === 'planner')!.key!;
    const said = await h.engine.svc.readTranscript({ taskId, key });
    assert.ok(said.some((i) => i.type === 'user' && /keeps out of this task \(web\); it may change only api/.test(text(i.text))), 'its first plan went back to it');
    const prompt = text(said.find((i) => i.type === 'prompt')!.text);
    assert.match(prompt, /lets this task change api only: plan no change in the other repositories/);
    assert.match(prompt, /Read these files first, in this order:\n(?:- .*\n)*- .*\/files\/card\.png\n/);
  } finally {
    h.hooks.dispose();
  }
});

test('engine: --repos in the words says the same; a repo or an agent there is none of is an error', async () => {
  const ws = workspace(['api', 'web'], 'repos:\n  api: {}\n  web: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add a thing --repos api' });
    assert.deepEqual((await h.engine.svc.state(taskId)).knownRepos, ['api']);
    await assert.rejects(h.engine.start({ text: 'Add a thing', repos: ['billing'] }), /repos this workspace does not have: billing/);
    await assert.rejects(h.engine.start({ text: 'Add a thing', model: { nobody: 'haiku' } }), /no agent "nobody"/);
  } finally {
    h.hooks.dispose();
  }
});
