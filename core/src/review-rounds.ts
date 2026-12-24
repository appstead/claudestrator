// A task's review rounds as its screen lists them: what each round's reviewers found, one finding per place, and what
// became of each since. Pure: read from the log and the steps made from it.
import { fixOf, mergedFindings } from './review-rules';
import type { Finding, OrchEvent, TaskState } from './types';
import type { FindingState, ReviewRound, StepItem } from './wire';

interface ReviewRoundsArgs {
  events: readonly OrchEvent[];
  state: TaskState;
  steps: readonly StepItem[];
}

interface FateArgs {
  finding: Finding;
  /** The round that found it. */
  round: number;
  state: TaskState;
  steps: readonly StepItem[];
  /** What the round after it found; none until each of its reviewers reported. */
  later: readonly Finding[] | undefined;
}

const samePlace = (a: Finding, b: Finding): boolean => a === b || (a.repo === b.repo && a.file === b.file && (a.line ? a.line === b.line : a.problem === b.problem));

/** What became of a finding: its fix round, the review after it, or no round at all. */
function fateOf({ finding, round, state, steps, later }: FateArgs): FindingState {
  if (finding.yours) return 'yours';
  if (!fixOf(state.pipeline.reviewLoop).includes(finding.severity)) return 'left';
  if (state.review.round <= round) return 'open';
  if (later) return later.some((f) => samePlace(f, finding)) ? 'again' : 'fixed';
  // The round under way: the steps that change code, in the finding's repo where it names one of the task's.
  const code = new Set(state.pipeline.stages.filter((st) => st.output === 'code').map((st) => st.agent));
  const all = steps.filter((s) => s.kind === 'agent' && s.round === round + 1 && code.has(s.agent ?? ''));
  const own = all.filter((s) => s.repo === finding.repo);
  const fixers = own.length ? own : all;
  if (fixers.some((s) => s.status === 'running')) return 'fixing';
  return fixers.length && fixers.every((s) => s.status === 'done') ? 'made' : 'next';
}

function reviewRounds({ events, state, steps }: ReviewRoundsArgs): ReviewRound[] {
  const found = new Map(events.flatMap((e) => (e.type === 'stage_completed' && e.verdict ? [[e.artifact, e.verdict.findings] as const] : [])));
  const byRound = new Map<number, Map<string, readonly Finding[]>>();
  /** The rounds in which a reviewer has not reported yet. */
  const under = new Set<number>();
  const reviewers = new Set(state.pipeline.stages.filter((st) => st.output === 'verdict').map((st) => st.agent));
  for (const s of steps) {
    const round = s.round ?? 1;
    if (s.verdict && s.artifact) byRound.set(round, new Map(byRound.get(round)).set(s.agent!, found.get(s.artifact) ?? []));
    else if (reviewers.has(s.agent ?? '') && s.status !== 'skipped') under.add(round);
  }
  const rounds = [...byRound].sort(([a], [b]) => a - b).map(([round, verdicts]) => ({ round, verdicts, findings: mergedFindings([...verdicts.values()].map((findings) => ({ findings }))) }));
  return rounds.map(({ round, verdicts, findings }) => {
    const later = under.has(round + 1) ? undefined : rounds.find((r) => r.round === round + 1)?.findings;
    return {
      round,
      findings: findings.map((f) => ({ ...f, agents: [...verdicts].flatMap(([agent, own]) => (own.some((g) => samePlace(g, f)) ? [agent] : [])), state: fateOf({ finding: f, round, state, steps, later }) })),
    };
  });
}

export { reviewRounds };
