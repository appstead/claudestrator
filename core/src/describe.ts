// One human line per persisted event, for the activity timeline.
import { startsText } from './machine';
import { wideningText } from './widen';
import type { Checkpoint, OrchEvent } from './types';

const at = (agent: string, repo?: string): string => `${agent}${repo ? ` @ ${repo}` : ''}`;

const READINESS: Record<string, string> = { ready: 'ready', not_ready: 'not ready', needs_check: 'needs a human check' };

const CHECKPOINT_TITLE: Record<string, string> = {
  'approve-step': 'Your approval',
  'approve-plan': 'Plan approval',
  'gate-failure': 'Checks are red',
  'agent-failure': 'An agent failed',
  'review-limit': 'Review rounds used up',
  'protected-changes': 'Settings changes to apply',
  'hook-failure': 'Commit failed',
  'confirm-push': 'Confirm push',
  'post-review': 'Post the review',
  split: 'Sub-tasks',
};

/** What a checkpoint is called where it is listed: an agent that said it cannot go on is blocked, not failed. */
const checkpointTitle = (cp: Pick<Checkpoint, 'id' | 'blocked'>): string => (cp.id === 'agent-failure' && cp.blocked ? 'An agent is blocked' : CHECKPOINT_TITLE[cp.id] || cp.id);

/** One line of the activity timeline. */
interface Described {
  tone: string;
  icon: string;
  text: string;
  artifact?: string;
}

function describeEvent(e: OrchEvent): Described | null {
  switch (e.type) {
    case 'task_created':
      return { tone: 'strong', icon: 'add', text: `${e.scenarioLabel ? `"${e.scenarioLabel}" task` : ({ readiness: 'Readiness check', audit: 'Audit' } as Record<string, string>)[e.scenario ?? ''] || 'Task'} created · ${e.pipeline.stages.map((s) => s.agent).join(' → ') || 'intake only'}` };
    case 'intake_completed':
      return { tone: 'normal', icon: 'note', text: `Ticket ready: ${e.spec.title}` };
    case 'stage_started':
      return { tone: 'normal', icon: 'play', text: `${at(e.agent, e.repo)} started` };
    case 'stage_completed': {
      let verdict = e.verdict ? (e.verdict.status === 'approved' ? ' · approved' : ` · changes requested (${e.verdict.findings.length} findings)`) : '';
      let tone = e.gates === 'fail' || (e.verdict && e.verdict.status === 'changes_requested') ? 'warn' : 'ok';
      if (e.readiness) {
        const met = e.readiness.criteria.filter((c) => c.status === 'met').length;
        verdict = ` · ${READINESS[e.readiness.verdict] || e.readiness.verdict} (${met}/${e.readiness.criteria.length} criteria met)`;
        if (e.readiness.verdict !== 'ready') tone = 'warn';
      }
      if (e.audit) {
        const n = (sev: string): number => e.audit!.findings.filter((f) => f.severity === sev).length;
        verdict = ` · ${e.audit.findings.length} findings (${['critical', 'high', 'medium', 'low'].map((sev) => `${n(sev)} ${sev}`).join(', ')})`;
        if (n('critical') || n('high')) tone = 'warn';
      }
      return { tone, icon: 'check', text: `${at(e.agent, e.repo)} finished${verdict}${e.gates === 'fail' ? ' · checks red' : e.gates === 'pass' ? ' · checks green' : ''}${e.forUser?.length ? ` · left to you: ${e.forUser.join('; ')}` : ''}`, artifact: e.artifact };
    }
    case 'stage_failed':
      if (e.bugs) return { tone: 'warn', icon: 'beaker', text: `${at(e.agent, e.repo)} found bugs, handed to the developers: ${e.bugs.map((b) => b.problem).join('; ')}` };
      if (e.again) return { tone: 'warn', icon: 'play', text: `${at(e.agent, e.repo)} runs again with the sandbox widened` };
      return { tone: 'error', icon: 'error', text: e.blocked ? e.error : `${at(e.agent, e.repo)} failed: ${e.error}` };
    case 'gates_ran':
      return { tone: e.status === 'fail' ? 'error' : e.status === 'pass' ? 'ok' : 'dim', icon: 'beaker', text: `Checks in ${e.repo || (e.repos || []).join(', ')} (attempt ${e.attempt}): ${e.status}` };
    case 'checkpoint_answered':
      return { tone: 'strong', icon: 'person', text: `You answered "${CHECKPOINT_TITLE[e.id] || e.id}": ${e.option}${e.feedback ? ` — "${e.feedback}"` : ''}` };
    case 'sandbox_widened':
      return { tone: 'warn', icon: 'note', text: `The sandbox opened for this task, which ${at(e.agent, e.repo)} needed: ${wideningText(e)}` };
    case 'worktree_chosen':
      return { tone: 'strong', icon: 'git-branch', text: `You moved the task to worktrees of its own${e.baseBranches ? `, from ${startsText(e.baseBranches)}` : ''}, instead of waiting for your checkouts` };
    case 'branch_joined':
      return { tone: 'normal', icon: 'git-branch', text: `On ${e.branch}, the branch its group's tasks share: ${Object.keys(e.starts).join(', ')}` };
    case 'committed':
      return { tone: 'normal', icon: 'git-commit', text: `Committed: ${e.repos.join(', ') || 'nothing to commit'}` };
    case 'commit_failed':
      return { tone: 'error', icon: 'error', text: `Commit failed in ${e.repo}` };
    case 'published':
      return { tone: 'ok', icon: 'git-pull-request', text: `Draft PRs opened: ${Object.keys(e.prs).join(', ')}` };
    case 'review_posted':
      return { tone: 'ok', icon: 'comment', text: `Review posted to the pull request${e.inline ? ` · ${e.inline} on its lines` : ''}` };
    case 'stopped':
      return { tone: 'warn', icon: 'debug-stop', text: `Stopped${e.reason ? `: ${e.reason}` : ''}` };
    case 'resumed':
      return { tone: 'normal', icon: 'debug-continue', text: 'Resumed' };
    case 'handed_off':
      return { tone: 'strong', icon: 'send', text: `Handed to ${e.to}` };
    case 'received':
      return { tone: 'strong', icon: 'inbox', text: `Received from ${e.from}` };
    case 'pipeline_changed':
      return { tone: 'strong', icon: 'edit', text: `Pipeline changed · ${e.pipeline.stages.map((s) => s.agent).join(' → ') || 'no agents'}` };
    case 'agent_stopped': {
      const p = e.payload || {};
      return { tone: 'dim', icon: 'circle-small', text: `${e.agent} session ended · ${p.turns || 0} turns · $${Number(p.costUsd || 0).toFixed(2)}` };
    }
    case 'agent_progress':
      return null;
    case 'pr_opened':
      return { tone: 'ok', icon: 'git-pull-request', text: `PR opened in ${e.repo}` };
    case 'jira_comment': {
      const what = ({ plan: 'the plan', prs: 'the PR links', report: 'the report' } as Record<string, string>)[e.what] || 'a comment';
      return e.ok
        ? { tone: 'ok', icon: 'comment', text: `Commented on ${e.key} with ${what}${e.via && e.via !== 'api' ? ` (${e.via.replace(/^mcp:/, 'via MCP ')})` : ''}` }
        : { tone: 'error', icon: 'error', text: `Jira comment on ${e.key} failed: ${e.error}` };
    }
    case 'note':
      return { tone: /^(error|run failed)/i.test(e.message) ? 'error' : 'dim', icon: 'info', text: e.message };
    case 'transition_rejected':
      return { tone: 'error', icon: 'warning', text: `Rejected ${e.event && (e.event as { type?: string }).type}: ${e.error}` };
    default: {
      // Every event type has a line in the activity feed; a new one must get one here.
      const unhandled: never = e;
      return unhandled;
    }
  }
}

export { describeEvent, checkpointTitle, CHECKPOINT_TITLE };
