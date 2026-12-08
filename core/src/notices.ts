// What every host tells you outside the dashboard: a checkpoint, a finished task, a failure, a permission prompt. One
// notice per event, said the same in VS Code, the JetBrains IDEs and the desktop app; each host only shows it. Its
// words come from tasks, agents and tools, so they go through plainNotice: none of it becomes a link.
import * as path from 'path';
import { checkpointTitle } from './describe';
import { isWebLink, plainNotice } from './view';
import type { EngineEvent, PermissionRequest } from './wire';

/** The `claudestrator.notifications` setting: all, needsYou or off. */
type NoticeLevel = 'all' | 'needsYou' | 'off';

/** The setting as stored, as one of its levels; an unknown value counts as the default. */
const noticeLevel = (v: unknown): NoticeLevel => (v === 'needsYou' || v === 'off' ? v : 'all');

/** What a notice offers: open the task, open its PRs, allow or deny what an agent asks. */
type NoticeAction = 'open' | 'openPrs' | 'allow' | 'deny';

interface Notice {
  severity: 'info' | 'warning' | 'error';
  /** A heading: `T-1 needs you`. */
  title: string;
  /** The one line a notification shows: `T-1 needs you: Plan approval`. */
  text: string;
  /** A second line, smaller (VS Code's detail, a JetBrains subtitle), or null. */
  detail: string | null;
  /** The line under a system notification's heading (the desktop app's). */
  body: string;
  taskId: string | null;
  /** Shown only while the dashboard is not in front: it asks or shows the same thing itself. */
  whenAway: boolean;
  /** For a permission: whether `text` shows all of what is asked. Only then is it offered to allow from here. */
  whole: boolean;
  actions: NoticeAction[];
  /** The task's PRs, web addresses only: a value is what `gh` printed, and a `command:` or `file:` one would run something. */
  prs: string[];
}

/** Whether a notice of this kind (one that needs you, or any) is shown at this level. */
const wanted = (level: NoticeLevel, kind: 'needsYou' | 'all'): boolean => level === 'all' || (level === 'needsYou' && kind === 'needsYou');

/** The notice for an engine event at this level, or null: most events are for the dashboard only. */
function noticeFor(e: EngineEvent, level: NoticeLevel): Notice | null {
  switch (e.name) {
    case 'checkpoint': {
      if (!wanted(level, 'needsYou')) return null;
      const { taskId, checkpoint, title } = e.data;
      const what = checkpointTitle(checkpoint);
      return notice({ severity: 'info', title: `${taskId} needs you`, text: `${taskId} needs you: ${what}`, detail: title, body: `${what}: ${title}`, taskId, whenAway: true, actions: ['open'] });
    }
    case 'finished': {
      if (!wanted(level, 'all')) return null;
      const { taskId, state } = e.data;
      const prs = Object.values(state.prs || {}).filter(isWebLink);
      const published = state.outcome === 'published';
      const what = published ? 'draft PRs are open' : state.outcome === 'pushed' ? 'the fixes are pushed to the pull request' : null;
      return notice({ severity: 'info', title: what ? `${taskId}: ${what}` : `${taskId} is done`, text: what ? `${taskId}: ${what}.` : `${taskId} is done.`, detail: null, body: firstLine(state.input), taskId, whenAway: false, actions: prs.length ? ['openPrs', 'open'] : ['open'], prs });
    }
    case 'log': {
      if (e.data.level !== 'error' || !wanted(level, 'all')) return null;
      const { taskId, message } = e.data;
      return notice({ severity: 'error', title: taskId ? `${taskId} failed` : 'Claudestrator', text: `${taskId ? `${taskId}: ` : ''}${message}`, detail: null, body: message, taskId: taskId ?? null, whenAway: true, actions: taskId ? ['open'] : [] });
    }
    case 'permission': {
      if (!wanted(level, 'needsYou')) return null;
      const p = e.data;
      // A command the notice cannot show whole is allowed on the dashboard, where you read all of it.
      const { text, whole } = permissionNotice(p);
      return notice({ severity: 'warning', title: `${p.taskId} asks for permission`, text, detail: `Task ${p.taskId}`, body: text, taskId: p.taskId, whenAway: true, whole, actions: [...(whole ? (['allow'] as const) : []), 'deny', 'open'] });
    }
    case 'changed':
    case 'output':
    case 'live':
    case 'permissionDone':
    case 'limits':
    case 'mcpLogin':
      return null;
    default: {
      const unhandled: never = e;
      return unhandled;
    }
  }
}

type NoticeArgs = Omit<Notice, 'whole' | 'prs'> & { whole?: boolean; prs?: string[] };

/** Every word of it plain; `whole` unless said otherwise (only a permission's text may be cut). */
function notice({ whole = true, prs = [], ...n }: NoticeArgs): Notice {
  return { ...n, title: plainNotice(n.title), text: plainNotice(n.text), detail: n.detail === null ? null : plainNotice(n.detail), body: plainNotice(n.body), whole, prs };
}

/** What a task was asked, as a notification's line: its first line, cut short. */
const BODY_CHARS = 140;
function firstLine(text: string): string {
  const line = text.trim().split('\n', 1)[0] ?? '';
  return line.length > BODY_CHARS ? `${line.slice(0, BODY_CHARS - 1)}…` : line;
}

/** The longest command a permission notification shows. */
const NOTICE_COMMAND = 120;

/**
 * A permission request as a notification says it, and whether it says all of it. A notification has room for one
 * short line: a longer command, one with line breaks or invisible characters, or one with an HTML comment (which a
 * host showing markup would hide the rest behind) is shown cut, and the notification then offers no Allow, only the
 * dashboard, which shows it whole.
 */
function permissionNotice(p: Pick<PermissionRequest, 'agent' | 'repo' | 'tool' | 'input'>): { text: string; whole: boolean } {
  const input = typeof p.input === 'object' && p.input !== null ? (p.input as Record<string, unknown>) : {};
  let what = `use ${p.tool}`;
  let whole = true;
  if (p.tool === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    const flat = command.replace(/[\p{Cc}\p{Cf}]+/gu, ' ');
    whole = flat === command && command.length <= NOTICE_COMMAND && !/<!--|-->/.test(command);
    what = `run \`${whole ? command : `${flat.replace(/<!--|-->/g, ' ').slice(0, NOTICE_COMMAND)}…`}\``;
  } else if (typeof input.file_path === 'string') what = `${p.tool.toLowerCase()} ${path.basename(input.file_path)}`;
  return { text: plainNotice(`${p.agent}${p.repo ? ` @ ${p.repo}` : ''} wants to ${what}`), whole };
}

export type { Notice, NoticeAction, NoticeLevel };
export { noticeFor, noticeLevel, permissionNotice, wanted };
