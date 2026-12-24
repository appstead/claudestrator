// The engine's errors: each with a code the hosts and the page act on (`busy`, `config_invalid`, `claude_login`…).
import type { IntakeErrorCode } from './intake';
import type { PrepareErrorCode } from './git';
import type { TransitionErrorCode } from './types';
import type { BlockedRepo } from './wire';

/** What the engine itself refuses or fails at. */
type OwnErrorCode =
  | 'agent_busy'
  | 'agents_parallel'
  | 'already_running'
  | 'bad_base'
  | 'bad_effort'
  | 'bad_file'
  | 'bad_model'
  | 'bad_group'
  | 'bad_instruction'
  | 'bad_scenario'
  | 'busy'
  | 'claude_login'
  | 'config_invalid'
  | 'empty_pipeline'
  | 'fetch_failed'
  | 'forge_host_unknown'
  | 'guard_unavailable'
  | 'invalid_event'
  | 'issue_ambiguous'
  | 'limit_reached'
  | 'linear_not_connected'
  | 'no_agent'
  | 'no_comment'
  | 'no_input'
  | 'no_report'
  | 'not_jira'
  | 'pipeline_fixed'
  | 'not_queued'
  | 'pipeline_locked'
  | 'post_failed'
  | 'pr_checkout_failed'
  | 'pr_diff_failed'
  | 'pr_failed'
  | 'pr_fetch_failed'
  | 'pr_moved'
  | 'pr_repo_unknown'
  | 'pr_review'
  | 'project_not_allowed'
  | 'protected_missing'
  | 'protected_off'
  | 'protected_path'
  | 'protected_repo'
  | 'push_failed'
  | 'repos_required'
  | 'running_elsewhere'
  | 'sandbox_unavailable'
  | 'split_failed'
  | 'stale_checkpoint'
  | 'state_moved'
  | 'stopped'
  | 'unknown_agent'
  | 'unknown_repo'
  | 'handoff_pending'
  | 'use_start'
  | 'wrong_branch'
  | 'wrong_scenario'
  | 'worktree_refused';

/** Every code an engine error carries: its own, a refused event's, a ticket's that could not be read, a branch's. */
type EngineErrorCode = OwnErrorCode | TransitionErrorCode | IntakeErrorCode | PrepareErrorCode;

class EngineError extends Error {
  readonly code: EngineErrorCode;
  blocked?: BlockedRepo[];

  constructor(code: EngineErrorCode, message: string, extra?: { blocked?: BlockedRepo[] | undefined }) {
    super(message);
    this.code = code;
    if (extra && extra.blocked) this.blocked = extra.blocked;
  }
}

export type { EngineErrorCode };
export { EngineError };
