// Why a task is where it is: what it waits for, what holds it back, and what a Resume would run into. Pure: the status
// is view.ts's (one place decides it), and the engine says what holds the task (`Holds`).
import type { Status, TaskError } from './wire';

/** What the engine knows that holds a task back, beside its state. */
interface Holds {
  /** How long the agents of a running task have shown no sign of work (ms), or null when none runs. */
  quietMs: number | null;
  /** After how long without one the watchdog stops an agent (ms). */
  stallMs: number;
  /** The account's used-up window, as the engine says it when it refuses to start an agent; null when none is. */
  usedUp: string | null;
  /** What keeps a Resume from running now: a branch-mode task on the same checkouts, or `limits.parallelTasks`. */
  busy: string | null;
  /** `limits.budgetUsd` and what the task spent; null without a budget. */
  budget: { limit: number; spent: number } | null;
}

type ReasonCode = 'running' | 'permission' | 'quiet' | 'elsewhere' | 'checkpoint' | 'stopped' | 'budget' | 'failed' | 'usage_limit' | 'busy' | 'queued' | 'interrupted' | 'ready' | 'corrupt';

interface Reason {
  code: ReasonCode;
  text: string;
}

interface ExplainInput {
  status: Pick<Status, 'key' | 'label'>;
  /** Why it stopped, as its `stopped` event says (`budget of $25 spent`, `stopped by you`). */
  stopReason?: string | undefined;
  error: TaskError | null;
  /** The process that runs it, when another one does, and whether that is the background engine. */
  elsewhere: { pid: number; background: boolean } | null;
  /** Its agents' questions waiting for you. */
  asking: number;
  /** Whether it has read its ticket yet. */
  started: boolean;
  /** What its run waits for in the queue: the task that holds its checkouts, or the cap. */
  queued?: string | undefined;
  holds: Holds | null;
}

/** A quiet agent is worth a word from this long on: a long tool call is normal, one this long may hang. */
const QUIET_NOTE_MS = 5 * 60000;

const minutes = (ms: number): number => Math.max(1, Math.round(ms / 60000));
const firstLine = (text: string | null | undefined): string => (text ?? '').split('\n')[0]!.trim();
const money = (usd: number): string => `$${usd.toFixed(2)}`;

/** The statuses a Resume (or Start, or Retry) runs from: what would hold it back then is worth saying too. */
const RESUMABLE = new Set(['stopped', 'failed', 'interrupted', 'ready']);

/** Why the task is where it is, the main reason first; nothing for a finished task. */
function explain({ status, stopReason, error, elsewhere, asking, started, queued, holds }: ExplainInput): Reason[] {
  const out: Reason[] = [];
  const spentAll = holds && holds.budget && holds.budget.spent >= holds.budget.limit ? holds.budget : null;
  switch (status.key) {
    case 'done':
      return [];
    case 'corrupt':
      return [{ code: 'corrupt', text: 'Its event log cannot be read, so nothing can run it.' }];
    case 'running':
      if (asking) out.push({ code: 'permission', text: `An agent waits for your permission (${asking === 1 ? 'one question' : `${asking} questions`}, below).` });
      else if (holds && holds.quietMs !== null && holds.quietMs >= QUIET_NOTE_MS) {
        out.push({ code: 'quiet', text: `Its agent has shown no sign of work for ${minutes(holds.quietMs)} min. Without one for ${minutes(holds.stallMs)} min it is stopped (a hung tool, MCP server or network?).` });
      } else out.push({ code: 'running', text: 'An agent is working on it.' });
      break;
    case 'elsewhere':
      out.push({
        code: 'elsewhere',
        text: elsewhere && elsewhere.background
          ? `The background engine runs it (process ${elsewhere.pid}), also with no window open: its steps show here as they are recorded, and Stop here stops it there.`
          : `It runs in another window${elsewhere ? ` (process ${elsewhere.pid})` : ''}: its steps show here as they are recorded, and Stop here stops it there.`,
      });
      break;
    case 'queued':
      out.push({ code: 'queued', text: `It waits in the queue and starts by itself once nothing holds it back: ${firstLine(queued)}.` });
      break;
    case 'waiting':
      out.push({ code: 'checkpoint', text: `It waits for your answer: ${status.label}.` });
      break;
    case 'stopped':
      if (spentAll && /budget/i.test(stopReason ?? '')) out.push({ code: 'budget', text: `It spent ${money(spentAll.spent)} of its budget of ${money(spentAll.limit)} (limits.budgetUsd), so no agent starts: raise the budget, or set it to 0 for none, to go on.` });
      else out.push({ code: 'stopped', text: `${status.label}${stopReason ? `: ${stopReason}` : ''}. Resume goes on from the same step.` });
      break;
    case 'failed':
      if (error && error.code === 'limit_reached') out.push({ code: 'usage_limit', text: `No agent could start: ${firstLine(error.message)}.` });
      else if (error && error.code === 'busy') out.push({ code: 'busy', text: `It did not start: ${firstLine(error.message)}.` });
      else out.push({ code: 'failed', text: `The run failed: ${firstLine(error && error.message) || 'no reason was recorded'}.` });
      break;
    case 'interrupted':
      out.push({ code: 'interrupted', text: 'A step was cut off while it ran (the window closed, or another tool runs the task). Resume starts that step again.' });
      break;
    case 'ready':
      out.push({ code: 'ready', text: started ? 'Nothing runs it now: Resume goes on from where it is.' : 'It has not started: Start reads its ticket first.' });
      break;
    default:
      out.push({ code: 'ready', text: `${status.label}.` });
  }
  if (!RESUMABLE.has(status.key) || !holds) return out;
  // What a Resume now would run into: said once, also when the main reason already is it.
  const has = (code: ReasonCode): boolean => out.some((r) => r.code === code);
  if (holds.usedUp && !has('usage_limit')) out.push({ code: 'usage_limit', text: `A Resume now would start no agent: ${holds.usedUp}.` });
  if (holds.busy && !has('busy')) out.push({ code: 'busy', text: `A Resume now would wait in the queue: ${holds.busy}.` });
  if (spentAll && !has('budget')) out.push({ code: 'budget', text: `Its budget is spent (${money(spentAll.spent)} of ${money(spentAll.limit)}, limits.budgetUsd): a Resume would stop again at once.` });
  return out;
}

export type { ExplainInput, Holds, Reason, ReasonCode };
export { QUIET_NOTE_MS, explain };
