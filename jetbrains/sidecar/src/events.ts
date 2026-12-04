// The engine's events the plugin hears: those it shows as notifications, each with the core's notice for it
// (core/src/notices.ts), so the IDE says what VS Code and the desktop app say and offers what they offer.
import { noticeFor, noticeLevel } from '../../../core/src/notices';
import type { EngineEvent } from '../../../core/src/wire';
import type { Outgoing } from './protocol';

/** The events the plugin hears: a permission answered elsewhere expires its notification. */
const HEARD: ReadonlySet<EngineEvent['name']> = new Set(['checkpoint', 'finished', 'log', 'permission', 'permissionDone']);

/** The message for an engine event, with its notice at the notifications `level` (null: none), or null when unheard. */
export function engineMessage(e: EngineEvent, level: unknown): Extract<Outgoing, { type: 'engine' }> | null {
  if (!HEARD.has(e.name)) return null;
  return { type: 'engine', name: e.name, data: e.data, notice: noticeFor(e, noticeLevel(level)) };
}
