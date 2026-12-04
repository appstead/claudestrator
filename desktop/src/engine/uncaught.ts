// An error nobody caught in the engine: the worker goes on, as VS Code's extension host does, the log keeps it, and
// the window says so, instead of the engine stopping without a word.
import type { FromEngine } from '../shared/protocol';

interface ReportArgs {
  error: unknown;
  /** The engine's log, once it is open. */
  log: ((data: { level: string; message: string }) => void) | null;
  send: (msg: FromEngine) => void;
}

export function reportUncaught({ error, log, send }: ReportArgs): void {
  const e = error instanceof Error ? error : new Error(String(error));
  const text = e.stack || e.message;
  console.error('[engine] uncaught', text);
  log?.({ level: 'error', message: `uncaught: ${text}` });
  send({ type: 'error', message: e.message });
}
