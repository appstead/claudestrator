// Whether Claude Code is signed in on this machine, as `claude auth status` says it (JSON with `loggedIn`).
import { execFile } from 'child_process';

/** The `loggedIn` of what `claude auth status` printed; false for anything that is not that JSON. */
export function parseAuthStatus(stdout: string): boolean {
  try {
    const raw: unknown = JSON.parse(stdout);
    return typeof raw === 'object' && raw !== null && (raw as { loggedIn?: unknown }).loggedIn === true;
  } catch {
    return false;
  }
}

/** Asks the `claude` at `command`; a command that fails or does not answer in time is not signed in. */
export function claudeSignedIn(command: string, timeoutMs = 20_000): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, ['auth', 'status'], { timeout: timeoutMs, maxBuffer: 1 << 16 }, (error, stdout) => resolve(!error && parseAuthStatus(stdout)));
  });
}
