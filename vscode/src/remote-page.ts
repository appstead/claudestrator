// The dashboard for the phone (the Telegram Mini App): a page session per phone, over the same orchestrator as the
// window's, for the page server (core/src/remote/server.ts). What the server lets through is only what the phone may
// ask (REMOTE_METHODS); a question the computer would ask in a modal cannot be answered from the phone.
import * as path from 'path';
import { PageSession, PAGE_SCRIPTS, deleteTask, type Question } from './panel';
import type { Orchestrator } from './orchestrator';
import type { PageOpener } from '../../core/src/remote/hub';

class PhoneSession extends PageSession {
  override async confirm({ message }: Question): Promise<boolean> {
    throw new Error(`${message} Answer that at the computer.`);
  }

  /** The phone's page asked in Telegram's own dialog before it sent this (CS.deleteFromPhone). */
  override async $deleteTask({ taskId }: { taskId: string }) {
    return deleteTask({ engine: this.engine, taskId, confirm: async () => true });
  }
}

/** The built page of this extension: its folder, and its scripts in their order. */
const phoneFiles = (orch: Orchestrator) => ({ dir: path.join(orch.context.extensionPath, 'dist', 'page'), scripts: PAGE_SCRIPTS });

/** A page session per phone that opens this window's folder: here, or through the hub of another window. */
function phoneOpener(orch: Orchestrator): PageOpener {
  return ({ post, visible, route }) => {
    const session = new PhoneSession({
      context: orch.context,
      orch,
      route: route ?? undefined,
      view: {
        get visible() {
          return visible();
        },
        post: async (msg) => (post(msg), true),
      },
    });
    return { onMessage: (msg) => void session.onMessage(msg), shown: () => session.shown(), dispose: () => session.dispose() };
  };
}

export { phoneFiles, phoneOpener, PhoneSession };
