// "Fix in chat": a failure the task screen shows (a hook that rejected the commit, red checks, an agent that failed,
// an error the run ended with) handed to an interactive Claude Code session, with what it needs to find the cause.
import * as path from 'path';
import type { Checkpoint, CheckpointId, Effort, Finding, PullRequestInfo, RecordedVerdict } from './types';
import type { FixSource } from './wire';

interface FixProblem {
  source: FixSource;
  /** What stopped the task, in a few words. */
  what: string;
  /** What to retry in Claudestrator once it is fixed. */
  retry: string;
  /** What it reported: a hook's or the checks' output, an agent's failure, the error. */
  text: string;
  /** The step it stopped at. */
  step?: { agent: string; repo?: string };
}

/** The checkpoints a fix by hand gets past: the others are decisions (a plan, a push, one more review round). */
const FIXABLE: Partial<Record<CheckpointId, { what: string; retry: string }>> = {
  'hook-failure': { what: 'a git hook rejected the commit', retry: 'the commit' },
  'gate-failure': { what: "the repo's checks failed", retry: 'the checks' },
  'agent-failure': { what: 'an agent failed', retry: 'the step' },
};

/** Errors a chat cannot fix: another run holds the task, or a sign-in is missing (the chat would need it too). */
const NOT_FIXABLE = new Set(['busy', 'claude_login', 'atlassian_not_configured', 'atlassian_auth']);

interface ProblemArgs {
  status: string;
  error: { code?: string | undefined; message?: string | undefined; blocked?: { repo: string; problem: string; files?: string[] | undefined }[] | undefined } | null | undefined;
  checkpoint: Pick<Checkpoint, 'id' | 'step' | 'reason'> | null;
  /** The checkpoint's output, as its screen shows it. */
  checkpointText: string;
}

/** Whether the task waits at a checkpoint whose failure a chat can fix: then its output is worth reading. */
const fixableCheckpoint = (cp: Pick<Checkpoint, 'id'> | null): boolean => Boolean(cp && FIXABLE[cp.id]);

/** The failure on the task screen a chat can fix, or null: the question the task waits at first, then a failed run. */
function fixProblem({ status, error, checkpoint, checkpointText }: ProblemArgs): FixProblem | null {
  const cp = checkpoint && FIXABLE[checkpoint.id];
  if (checkpoint && cp) {
    const text = checkpointText.trim() || (checkpoint.reason ?? '').trim();
    if (!text) return null;
    return { source: 'checkpoint', ...cp, text, ...(checkpoint.step && { step: { agent: checkpoint.step.agent, ...(checkpoint.step.repo && { repo: checkpoint.step.repo }) } }) };
  }
  if (status !== 'failed' || !error || (error.code && NOT_FIXABLE.has(error.code))) return null;
  const blocked = (error.blocked ?? []).map((b) => `${b.repo}: ${b.problem}${b.files && b.files.length ? `\n  ${b.files.join('\n  ')}` : ''}`);
  const text = [error.message ?? '', ...blocked].join('\n').trim();
  return text ? { source: 'error', what: 'the run failed', retry: 'the task', text } : null;
}

/** The most of a failure's output the prompt carries: it goes on a command line, and Windows allows 32k characters. */
const MAX_TEXT = 12000;

/** Without terminal colours and NULs (no command line takes one); a long output keeps its start and its end. */
function clip(text: string, max = MAX_TEXT): string {
  // eslint-disable-next-line no-control-regex -- terminal colour codes are what is removed
  const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\0/g, '');
  if (clean.length <= max) return clean;
  const head = Math.round(max * 0.75);
  const tail = max - head;
  return `${clean.slice(0, head)}\n[… ${clean.length - max} characters cut …]\n${clean.slice(-tail)}`;
}

interface FixRepo {
  name: string;
  dir: string;
}

/**
 * Where the chat starts: the repo the failure is in (its step's, or the one a hook's output starts with, `api: …`),
 * the only repo of the task, or the workspace. The other repos are added with `--add-dir`.
 */
function fixDirs({ root, repos, problem }: { root: string; repos: FixRepo[]; problem: FixProblem }): { cwd: string; addDirs: string[] } {
  const named = problem.step?.repo ?? repos.find((r) => problem.text.startsWith(`${r.name}:`))?.name;
  const home = repos.find((r) => r.name === named) ?? (repos.length === 1 ? repos[0] : undefined);
  const cwd = home ? home.dir : root;
  const inside = (dir: string): boolean => {
    const rel = path.relative(cwd, dir);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  return { cwd, addDirs: [...new Set(repos.map((r) => r.dir).filter((d) => !inside(d)))] };
}

interface PromptArgs {
  taskId: string;
  title: string;
  branch: string | null;
  repos: FixRepo[];
  taskDir: string;
  problem: FixProblem;
}

/** What the chat starts with: the failure, where it happened, and what not to do (Claudestrator commits and pushes). */
function fixPrompt({ taskId, title, branch, repos, taskDir, problem }: PromptArgs): string {
  const lines = [`Claudestrator task ${taskId} ("${title}") stopped: ${problem.what}.`, ''];
  if (problem.step) lines.push(`Step: ${problem.step.agent}${problem.step.repo ? ` in ${problem.step.repo}` : ''}`);
  if (branch) lines.push(`Task branch: ${branch}`);
  if (repos.length) lines.push('Repos:', ...repos.map((r) => `- ${r.name}: ${r.dir}`));
  lines.push(`Task folder (ticket, plan, agents' reports, events.ndjson): ${taskDir}`, '', 'What it reported:', '```', clip(problem.text), '```', '');
  lines.push(
    `Find the cause and fix it. I retry ${problem.retry} in Claudestrator afterwards, so:`,
    "- do not commit, push or open a PR: Claudestrator commits and pushes the task's work itself;",
    branch ? `- leave every repo on ${branch}, unless getting back to it is the fix;` : '- do not switch branches;',
    '- if the cause is outside the code (a setting, a permission, the sandbox, a tool that is missing), tell me what to change rather than work around it.'
  );
  return lines.join('\n');
}

/** The findings of a pull request's review that you left in: `omit` holds the ids (`<verdict>.<finding>`) you unticked. */
function reviewFindings(verdicts: readonly RecordedVerdict[], omit: readonly string[] = []): Finding[] {
  return verdicts.flatMap((v, vi) => v.findings.filter((_, fi) => !omit.includes(`${vi}.${fi}`)));
}

interface ReviewFixArgs {
  taskId: string;
  pr: PullRequestInfo;
  /** Where the chat starts: a worktree of the pull request's repo, made at its tip. */
  dir: string;
  taskDir: string;
  findings: readonly Finding[];
  /** The config forbids naming an AI in commits (`policy.forbidAiAttribution`). */
  noAttribution: boolean;
}

/**
 * What the chat after a pull request's review starts with: fix what the review found, on top of the PR's branch, and
 * push it there. Its worktree is detached (the branch may be checked out elsewhere), so the push names the branch.
 */
function reviewFixPrompt({ taskId, pr, dir, taskDir, findings, noAttribution }: ReviewFixArgs): string {
  const where = (f: Finding) => (f.file ? `${f.file}${f.line !== undefined ? `:${f.line}` : ''} ` : '');
  const lines = [
    'Fix by review comments and push to PR.',
    '',
    `Pull request: ${pr.url} (${pr.head} → ${pr.base}), in the repo ${pr.repo}.`,
    `This folder (${dir}) is a worktree of its own, made at the tip of the pull request's branch, with no branch checked out. The review read ${pr.headSha.slice(0, 12)}.`,
    `The review is Claudestrator task ${taskId}; its reviewers' reports are in ${taskDir}/reviews.`,
    '',
  ];
  if (findings.length) lines.push('What the review found:', ...findings.map((f) => `- [${f.severity}] ${where(f)}${f.problem}${f.fix ? ` → ${f.fix}` : ''}`));
  else lines.push('The review found nothing to fix here: read the comments on the pull request, if any.');
  lines.push(
    '',
    'How:',
    `- first \`git fetch origin ${pr.head}\`: if the branch has commits this folder lacks, start from its tip (\`git switch --detach FETCH_HEAD\`);`,
    "- fix what holds; where a finding is wrong, leave the code and tell me why;",
    "- run the repo's checks for what you changed;",
    `- commit, then push to the PR's branch: \`git push origin HEAD:${pr.head}\`. Never force-push;`,
    ...(noAttribution ? ['- name no AI in the commit message (no Co-Authored-By or Generated-with lines);'] : []),
    '- do not merge the pull request or post comments on it.'
  );
  return lines.join('\n');
}

interface RefinePlanArgs {
  taskId: string;
  /** The plan as the developers will read it once you approve it. */
  planFile: string;
  ticketFile: string;
}

/**
 * What the chat over a plan that waits for your approval starts with: talk it over, and change it in its file, which the
 * developers read once you approve it. What the engine took from its data block (repos, branch) stays as it was.
 */
function refinePlanPrompt({ taskId, planFile, ticketFile }: RefinePlanArgs): string {
  return [
    `Let's talk over the plan of Claudestrator task ${taskId} before I approve it, and change it where I ask.`,
    '',
    `The plan: ${planFile}`,
    `The ticket: ${ticketFile}`,
    '',
    'How:',
    '- answer my questions about the plan; read the code to answer them, but change no code and no repository: this is planning only;',
    "- when I ask for a change, edit the plan file in place: keep its shape, a section per repository headed with its name, and the json block at its end;",
    "- its repositories, type and branch name stay as they are: if the plan needs another repository, tell me, and I ask the planner for it with Request changes on the task's screen;",
    "- when I am happy with it, I approve the plan on the task's screen: the developers read this file as it is then.",
    '',
    'Start by asking me what I want to discuss or change.',
  ].join('\n');
}

/** A model as `claude --model` takes it: an alias (`opus`, `opus[1m]`) or a full id; never something read as an option. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;

/**
 * `claude`'s arguments: the prompt first (`--add-dir` takes every word after it), then the model and effort chosen, and
 * the session's settings (`--settings`, JSON: the hooks that report its state).
 */
function fixArgs({ prompt, model, effort, addDirs, settings }: { prompt: string; model?: string | undefined; effort?: Effort | undefined; addDirs: string[]; settings: string }): string[] {
  return [prompt, ...(model && model !== 'inherit' ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), '--settings', settings, ...(addDirs.length ? ['--add-dir', ...addDirs] : [])];
}

export type { FixProblem };
export { fixProblem, fixableCheckpoint, fixDirs, fixPrompt, fixArgs, clip, reviewFindings, reviewFixPrompt, refinePlanPrompt, MODEL_ID };
