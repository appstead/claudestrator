// Claude Code sessions in a terminal that Claudestrator opened (Fix in chat, Continue in terminal, the Claudestrator
// terminal, a merge to resolve): they are yours, and Claude Code asks you before it changes anything. Their hooks tell
// Claudestrator what each is doing, so the dashboard can say that one works, waits for you, or finished. Pure: the host
// keeps the sessions, this says what a hook event makes of one.

/** What opened the terminal. */
type TermKind = 'fix' | 'review-fix' | 'plan' | 'continue' | 'claude' | 'merge';

/**
 * `starting`: Claude Code is up, nothing asked yet. `working`: a turn runs. `blocked`: it asks you (a permission, a
 * question). `done`: the turn ended and you have not looked since. `idle`: it waits for your next message. `ended`: the
 * session or its terminal closed.
 */
type TermState = 'starting' | 'working' | 'blocked' | 'done' | 'idle' | 'ended';

interface TermSession {
  id: string;
  kind: TermKind;
  /** The terminal's name, as the editor shows it: `Fix · CP-123`. */
  title: string;
  taskId?: string | undefined;
  repo?: string | undefined;
  state: TermState;
  /** When the state last changed (ms). */
  since: number;
  /** What Claude Code said when it asked you, cut short; only while `blocked`. */
  note?: string | undefined;
}

/**
 * The hook events a session reports, by the name Claude Code gives them. Tool calls only say that a turn runs: the
 * server reads no body for them (a Write carries a whole file).
 */
const TERM_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd'] as const;
type TermEventName = (typeof TERM_EVENTS)[number];

/** Events whose body is read: only a notification's text matters, and it is short. */
const READS_BODY: ReadonlySet<TermEventName> = new Set(['Notification']);

type TermEvent =
  | { event: 'SessionStart' | 'UserPromptSubmit' | 'PostToolUse' | 'Stop' | 'SessionEnd' }
  | { event: 'Notification'; kind: NotificationKind; message: string };

/** `ask`: it waits for your answer. `waiting`: it waits for your next message. `other`: neither (a sign-in went through). */
type NotificationKind = 'ask' | 'waiting' | 'other';

const NOTE_CHARS = 200;

const isTermEvent = (name: string): name is TermEventName => (TERM_EVENTS as readonly string[]).includes(name);

/**
 * Claude Code's `notification_type`, else its message (a Claude Code without the field): a permission prompt or a
 * question is a question for you; the idle prompt says it waits for your next message.
 */
function notificationKind(type: unknown, message: string): NotificationKind {
  switch (type) {
    case 'permission_prompt':
    case 'elicitation_dialog':
    case 'agent_needs_input':
      return 'ask';
    case 'idle_prompt':
      return 'waiting';
    case undefined:
      if (/permission|approv/i.test(message)) return 'ask';
      if (/waiting for your input/i.test(message)) return 'waiting';
      return 'other';
    default:
      return 'other';
  }
}

/** A notification's body as Claude Code posts it, or null when it is not that shape. */
function parseNotification(body: unknown): TermEvent | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { message, notification_type: type } = body as Record<string, unknown>;
  if (typeof message !== 'string') return null;
  if (type !== undefined && typeof type !== 'string') return null;
  // eslint-disable-next-line no-control-regex -- control characters are what is removed
  const clean = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return { event: 'Notification', kind: notificationKind(type, clean), message: clean.length > NOTE_CHARS ? `${clean.slice(0, NOTE_CHARS - 1)}…` : clean };
}

interface NextTermStateArgs {
  s: TermSession;
  e: TermEvent;
  now: number;
}

/** What a hook event makes of a session. An ended one stays ended: a late event does not bring it back. */
function nextTermState({ s, e, now }: NextTermStateArgs): TermSession {
  if (s.state === 'ended') return s;
  const to = (state: TermState, note?: string): TermSession => (state === s.state && note === s.note ? s : { ...s, state, since: state === s.state ? s.since : now, note });
  switch (e.event) {
    case 'SessionStart':
      return s.state === 'starting' ? s : to(s.state === 'blocked' ? 'blocked' : 'starting', s.note);
    case 'UserPromptSubmit':
    case 'PostToolUse':
      return to('working');
    case 'Notification':
      if (e.kind === 'ask') return to('blocked', e.message);
      // The idle prompt comes a while after a turn ended: a result you have not looked at stays new.
      if (e.kind === 'waiting') return s.state === 'done' ? s : to('idle');
      return s;
    case 'Stop':
      return to('done');
    case 'SessionEnd':
      return to('ended');
    default: {
      const unhandled: never = e;
      return unhandled;
    }
  }
}

/** You looked at the terminal: a finished turn is no longer new. */
const seenTerm = (s: TermSession, now: number): TermSession => (s.state === 'done' ? { ...s, state: 'idle', since: now } : s);

/** Whether a session waits for you: it asks something, or finished a turn you have not looked at. */
const needsYou = (s: Pick<TermSession, 'state'>): boolean => s.state === 'blocked' || s.state === 'done';

export type { TermEvent, TermKind, TermSession, TermState };
export { TERM_EVENTS, READS_BODY, isTermEvent, needsYou, nextTermState, notificationKind, parseNotification, seenTerm };
