// What a review round comes to under its Loop's rule (LoopRule): the findings, one per place; the severities over the
// Loop's limits; and those a fix round fixes. Pure: machine.ts decides with it, prompt.ts tells the fixers.
import type { Finding, ReviewLoop, Severity } from './types';

/** No blocker or major: a Loop that sets no limits of its own stops there. */
const DEFAULT_UNTIL: Readonly<Partial<Record<Severity, number>>> = { blocker: 0, major: 0 };
/** What a fix round fixes when its Loop does not say. */
const DEFAULT_FIX: readonly Severity[] = ['blocker', 'major'];
const RANK: Record<Severity, number> = { minor: 0, major: 1, blocker: 2 };

type Rule = Pick<ReviewLoop, 'until' | 'fix'> | null | undefined;

const untilOf = (loop: Rule): Partial<Record<Severity, number>> => (loop && loop.until) || DEFAULT_UNTIL;
const fixOf = (loop: Rule): readonly Severity[] => (loop && loop.fix) || DEFAULT_FIX;

/**
 * The findings of a round's reviews, one per place: two reviewers on the same line of a file make one finding, of the
 * higher severity. Findings without a line are each their own.
 */
function mergedFindings(verdicts: readonly { findings: readonly Finding[] }[]): Finding[] {
  const out: Finding[] = [];
  const at = new Map<string, number>();
  for (const f of verdicts.flatMap((v) => v.findings)) {
    const key = f.file && f.line ? `${f.repo ?? ''}\u0000${f.file}\u0000${f.line}` : null;
    const i = key === null ? undefined : at.get(key);
    if (i === undefined) {
      if (key !== null) at.set(key, out.length);
      out.push(f);
    } else if (RANK[f.severity] > RANK[out[i]!.severity]) out[i] = f;
  }
  return out;
}

/** The severities of which the findings are more than the Loop allows, worst first; none: the review passes. */
function overLimits(findings: readonly Finding[], loop: Rule): Severity[] {
  const until = untilOf(loop);
  return (['blocker', 'major', 'minor'] as const).filter((sev) => until[sev] !== undefined && findings.filter((f) => f.severity === sev).length > until[sev]!);
}

/** The findings a fix round fixes: of the severities in the Loop's `fix`. */
const findingsToFix = (findings: readonly Finding[], loop: Rule): Finding[] => findings.filter((f) => fixOf(loop).includes(f.severity));

export { DEFAULT_FIX, untilOf, fixOf, mergedFindings, overLimits, findingsToFix };
