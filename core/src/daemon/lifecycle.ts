// When the background engine exits: once it has run no task and had no window for a while, or, asked to drain (a newer
// build took over), as soon as its tasks are through.

/** How long an engine with no task and no window stays up: a window reopened soon finds it still there. */
export const IDLE_GRACE_MS = 10 * 60_000;

interface ExitArgs {
  /** Tasks it runs now. */
  running: number;
  /** Windows (and other clients) connected now. */
  clients: number;
  draining: boolean;
  /** Since when it has had no task and no client; null while it has either. */
  idleSince: number | null;
  now: number;
  graceMs?: number;
}

export function shouldExit({ running, clients, draining, idleSince, now, graceMs = IDLE_GRACE_MS }: ExitArgs): boolean {
  if (running > 0) return false;
  if (draining) return true;
  if (clients > 0 || idleSince === null) return false;
  return now - idleSince >= graceMs;
}
