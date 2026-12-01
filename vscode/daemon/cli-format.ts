// How `claudestrator` prints what the engine answers, for a person (with --json it prints the answer as it is).
import type { TaskReport } from '../../core/src/bridge';
import type { ScenarioLine, TaskLine } from '../../core/src/terminal';

const pad = (s: string, n: number): string => (s.length >= n ? s : s + ' '.repeat(n - s.length));

export function formatTasks(tasks: readonly TaskLine[]): string {
  if (!tasks.length) return 'No tasks yet.';
  const id = Math.max(...tasks.map((t) => t.taskId.length));
  const status = Math.max(...tasks.map((t) => t.status.length));
  return tasks.map((t) => `${pad(t.taskId, id)}  ${pad(t.status, status)}  ${t.title}${t.scenario && t.scenario !== 'deliver' ? `  (${t.scenario})` : ''}`).join('\n');
}

export function formatScenarios(scenarios: readonly ScenarioLine[]): string {
  const id = Math.max(0, ...scenarios.map((s) => s.id.length));
  return scenarios.map((s) => `${pad(s.id, id)}  ${s.label}${s.description ? ` — ${s.description}` : ''}`).join('\n');
}

export function formatReport(r: TaskReport): string {
  const lines = [`${r.taskId}  ${r.title}`, `status: ${r.status} (${r.phase})`];
  if (r.scenario && r.scenario !== 'deliver') lines.push(`scenario: ${r.scenario}`);
  if (r.branch) lines.push(`branch: ${r.branch}`);
  for (const [repo, url] of Object.entries(r.prs)) lines.push(`PR ${repo}: ${url}`);
  if (r.costUsd) lines.push(`cost: $${r.costUsd.toFixed(2)}`);
  if (r.steps.length) lines.push(`steps: ${r.steps.map((s) => `${s.agent}${s.repo ? `@${s.repo}` : ''} ${s.status}`).join(', ')}`);
  if (r.error) lines.push(`error: ${r.error}`);
  for (const w of r.why) lines.push(`why: ${w}`);
  if (r.checkpoint) lines.push('', `waits for your answer (${r.checkpoint.id}): ${r.checkpoint.options.join(' | ')}`, `  claudestrator answer ${r.taskId} <option> [--feedback "…"]`, '', r.checkpoint.text.trim());
  lines.push('', `files: ${r.taskDir}`);
  return lines.join('\n');
}

/** A short line for what a tool was given: its command, its file, else its input cut. */
function toolInput(input: unknown): string {
  if (typeof input !== 'object' || input === null) return '';
  const o = input as Record<string, unknown>;
  const pick = ['command', 'file_path', 'path', 'pattern', 'url', 'query'].map((k) => o[k]).find((v) => typeof v === 'string');
  const text = typeof pick === 'string' ? pick : JSON.stringify(input);
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** One line of a transcript (`transcripts/*.ndjson`) as a person reads it; null for what is not worth a line. */
export function formatTranscriptLine(line: string): string | null {
  let item: unknown;
  try {
    item = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof item !== 'object' || item === null) return null;
  const o = item as Record<string, unknown>;
  const text = (k: string): string => (typeof o[k] === 'string' ? (o[k] as string) : '');
  switch (o.type) {
    case 'text':
      return text('text').trim() || null;
    case 'tool_use':
      return `> ${text('name')} ${toolInput(o.input)}`.trimEnd();
    case 'tool_result':
      return o.isError === true ? `  error: ${text('text').split('\n')[0]!.slice(0, 200)}` : null;
    case 'blocked':
      return `  blocked ${text('tool')}: ${text('reason')}`;
    case 'user':
      return `>> ${text('text').trim()}`;
    case 'gates':
      return `checks ${text('status')}: ${text('summary')}`;
    case 'turn_end':
      return `-- turn ended${o.ok === false ? ' with an error' : ''}${typeof o.costUsd === 'number' ? ` ($${o.costUsd.toFixed(2)})` : ''}`;
    default:
      return null;
  }
}
