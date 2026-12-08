// When the background engine exits: once it has run no task, had no window and polled no Telegram bot for a while, or,
// asked to drain (a newer build took over), as soon as its tasks are through.

/** How long an engine with no task, no window and no bot stays up: a window reopened soon finds it still there. */
export const IDLE_GRACE_MS = 10 * 60_000;

interface ExitArgs {
  /** Tasks it runs now. */
  running: number;
  /** Windows (and other clients) connected now. */
  clients: number;
  draining: boolean;
  /** A Telegram bot polls in it: on a machine with no window, the phone reaches the engine only while it runs. */
  bot: boolean;
  /** Since when it has had no task, no client and no bot; null while it has one. */
  idleSince: number | null;
  now: number;
  graceMs?: number;
}

export function shouldExit({ running, clients, bot, draining, idleSince, now, graceMs = IDLE_GRACE_MS }: ExitArgs): boolean {
  if (running > 0) return false;
  if (draining) return true;
  if (clients > 0 || bot || idleSince === null) return false;
  return now - idleSince >= graceMs;
}
