// What the machine that hands a task away writes before anything leaves it: the handoff it is about to try, in the
// task's folder. While it is there the handoff is not over: the receiver may have the task, and only asking it (see
// reconcileHandoff) tells. It is the sender's own, so it never goes along in the archive.
import * as fs from 'fs';
import * as path from 'path';
import { HANDOFF_ID } from './handoff';

export const INTENT_FILE = 'handoff.intent';

export interface HandoffIntent {
  handoffId: string;
  /** The machine as the dashboard names it. */
  to: string;
  at: string;
}

export async function writeIntent({ dir, intent }: { dir: string; intent: HandoffIntent }): Promise<void> {
  await fs.promises.writeFile(path.join(dir, INTENT_FILE), `${JSON.stringify(intent)}\n`);
}

/** The intent in a task's folder, or null when there is none or what is there is not one. */
export async function readIntent(dir: string): Promise<HandoffIntent | null> {
  const text = await fs.promises.readFile(path.join(dir, INTENT_FILE), 'utf8').catch(() => null);
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const { handoffId, to, at } = raw as Record<string, unknown>;
  if (typeof handoffId !== 'string' || !HANDOFF_ID.test(handoffId) || typeof to !== 'string' || typeof at !== 'string') return null;
  return { handoffId, to, at };
}

export async function clearIntent(dir: string): Promise<void> {
  await fs.promises.rm(path.join(dir, INTENT_FILE), { force: true });
}
