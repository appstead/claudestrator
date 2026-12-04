// What the desktop app tells you outside the window: the core's notices (core/src/notices.ts), as system
// notifications. They have no buttons: the dashboard is where you answer.
import { noticeFor as coreNotice, type NoticeLevel } from '../../../core/src/notices';
import type { EngineEvent } from '../../../core/src/wire';
import type { Notice } from '../shared/protocol';

export { noticeLevel } from '../../../core/src/notices';

/** The system notification for an engine event at this level, or null. */
export function noticeFor(e: EngineEvent, level: NoticeLevel): Notice | null {
  const n = coreNotice(e, level);
  return n && { title: n.title, body: n.body, whenAway: n.whenAway };
}
