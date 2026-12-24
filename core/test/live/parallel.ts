// A live run of a Parallel under a budget, stopped while both its reviewers work and resumed, against the Claude Code
// CLI installed here (part of `npm run test:live`; a few cents on haiku). It checks what a fake CLI cannot: that each
// real reviewer session is started with its share of what is left of the budget (and Claude Code takes the flag), that
// Stop ends both real sessions mid-turn with nothing of the task left running, and that Resume runs the group again to
// the end.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

import { Engine } from '../../src/engine';
import { ClaudeRunner, parseFlags, type ClaudeSession, type SessionRequest } from '../../src/runner';
import { HookServer } from '../../src/hookserver';
import { setChildEnv } from '../../src/git';
import { workspaceLayout } from '../../src/state';

const BUDGET = 2;
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function workspace(): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-live-parallel-')));
  git(ws, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(ws, 'package.json'), `${JSON.stringify({ name: 'greet', version: '1.0.0', private: true }, null, 2)}\n`);
  git(ws, 'add', '.');
  git(ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(
    path.join(ws, '.claudestrator', 'config.yaml'),
    `repos:
  app:
    path: .
agents:
  developer: { model: haiku, effort: low }
  reviewer: { model: haiku, effort: low }
  security-reviewer: { extends: reviewer, description: Reviews the diff for security problems only }
limits: { budgetUsd: ${BUDGET}, reviewRounds: 1 }
scenarios:
  ship-reviewed:
    label: Ship reviewed
    agents:
      - developer
      - parallel: [reviewer, security-reviewer]
`
  );
  return ws;
}

const TASK = 'Create greet.js exporting greet(name) that returns "Hello, <name>!". Keep it tiny. --repos app';
const REVIEWERS = ['reviewer', 'security-reviewer'];

const until = async (fn: () => boolean | Promise<boolean>, ms: number): Promise<boolean> => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

interface CheckArgs {
  name: string;
  ok: boolean;
  detail?: string | undefined;
}

async function main(): Promise<void> {
  const claude = process.env.CLAUDE_PATH || 'claude';
  const version = execFileSync(claude, ['--version'], { encoding: 'utf8' }).trim();
  const flags = parseFlags(execFileSync(claude, ['--help'], { encoding: 'utf8' }));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 'live', GIT_AUTHOR_EMAIL: 'live@example.com', GIT_COMMITTER_NAME: 'live', GIT_COMMITTER_EMAIL: 'live@example.com' };
  delete env.CLAUDECODE;
  setChildEnv(env);
  const ws = workspace();
  console.log(`Claude Code ${version}\nworkspace: ${ws}`);

  const hooks = new HookServer();
  await hooks.listen();
  const real = new ClaudeRunner({ command: () => claude, version: () => version, flags: () => flags, settingSources: () => ['project', 'local'], env: () => ({}) });
  // What each session was started with, and the session itself: the real runner, watched.
  const started: { agent: string; maxBudgetUsd: number | undefined; session: ClaudeSession }[] = [];
  const runner = {
    start: async (req: SessionRequest): Promise<ClaudeSession> => {
      const session = await real.start(req);
      started.push({ agent: (req.name ?? '').split(' · ').pop() ?? '', maxBudgetUsd: req.maxBudgetUsd, session });
      return session;
    },
  };
  const engine = new Engine({ workspace: ws, layout: workspaceLayout(ws), runner, hooks });
  engine.on('log', (l: { level: string; message: string }) => console.log(`  [${l.level}] ${l.message}`));

  const results: [string, boolean, string][] = [];
  const check = ({ name, ok, detail = '' }: CheckArgs): void => void results.push([name, ok, detail]);
  try {
    check({ name: 'Claude Code takes --max-budget-usd', ok: flags.has('--max-budget-usd') });
    const { taskId } = await engine.start({ text: TASK, scenario: 'ship-reviewed', auto: true });
    const run = engine.run(taskId).catch((e: Error) => e);

    // Both reviewers at work: two sessions of the task, each in its turn.
    const both = await until(() => (engine.sessions.get(taskId)?.length ?? 0) === 2 && engine.tracker.inTurn(taskId).length > 0, 6 * 60000);
    check({ name: 'both reviewers work at once', ok: both, detail: `${engine.sessions.get(taskId)?.length ?? 0} sessions` });
    if (!both) throw new Error(`the group did not start: ${JSON.stringify(engine.lastError(taskId))}`);
    const shares = started.filter((x) => REVIEWERS.includes(x.agent));
    const spentBefore = (await engine.svc.events(taskId)).filter((e) => e.type === 'agent_stopped').reduce((a, e) => a + (Number((e as { payload?: { costUsd?: unknown } }).payload?.costUsd) || 0), 0);
    const left = BUDGET - spentBefore;
    check({ name: 'each reviewer has half of what is left of the budget', ok: shares.length === 2 && shares.every((x) => x.maxBudgetUsd !== undefined && Math.abs(x.maxBudgetUsd - left / 2) < 0.02), detail: `${shares.map((x) => `${x.agent} $${x.maxBudgetUsd?.toFixed(2)}`).join(', ')} of $${left.toFixed(2)} left` });

    await engine.stop(taskId);
    await run;
    const ended = await until(() => shares.every((x) => x.session.ended), 20000);
    check({ name: 'Stop ended both real sessions mid-turn', ok: ended, detail: shares.map((x) => `${x.agent}: ${x.session.ended ? 'ended' : 'still running'}`).join(', ') });
    check({ name: 'nothing of the task is left running', ok: !engine.isRunning(taskId) && !engine.sessions.has(taskId) && !engine.stoppableRunning(taskId) });
    let s = await engine.svc.state(taskId);
    check({ name: 'the task is stopped', ok: s.status === 'stopped', detail: `${s.status}, at: ${s.running.map((x) => x.agent).join(', ') || 'none running'}` });

    await engine.resume(taskId);
    await until(() => engine.isRunning(taskId), 5000);
    await until(() => !engine.isRunning(taskId), 6 * 60000);
    s = await engine.svc.state(taskId);
    const verdicts = REVIEWERS.map((a) => s.review.lastVerdicts.find((v) => v.agent === a) ?? s.review.verdicts.find((v) => v.agent === a));
    check({ name: 'Resume ran the group again, and both reviewers reported', ok: verdicts.every(Boolean), detail: verdicts.map((v, i) => `${REVIEWERS[i]}: ${v ? v.status : 'none'}`).join(', ') });
    const again = started.filter((x) => REVIEWERS.includes(x.agent)).slice(2);
    check({ name: 'the resumed reviewers share what is left too', ok: again.length === 2 && again[0]!.maxBudgetUsd === again[1]!.maxBudgetUsd, detail: again.map((x) => `$${x.maxBudgetUsd?.toFixed(2)}`).join(', ') });
    check({ name: 'the task goes on past the group, with no error', ok: s.status !== 'stopped' && !engine.lastError(taskId) && (Boolean(s.checkpoint) || s.status === 'done'), detail: s.checkpoint ? s.checkpoint.id : `${s.status} ${engine.lastError(taskId)?.message ?? ''}` });
    const spent = await engine.spentUsd(taskId);
    check({ name: 'the task stayed within its budget', ok: spent > 0 && spent <= BUDGET, detail: `$${spent.toFixed(3)} of $${BUDGET}` });
  } finally {
    hooks.dispose();
  }
  for (const [name, ok, detail] of results) console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` (${detail})` : ''}`);
  if (results.some(([, ok]) => !ok)) process.exitCode = 1;
}

main().catch((e: Error) => {
  console.error(e);
  process.exitCode = 1;
});
