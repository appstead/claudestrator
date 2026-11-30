// What the app does when its window closes or you quit while tasks run: they keep going with the window closed (in
// the tray on Linux and Windows, in the Dock on macOS) unless you stop them. Electrobun's API is not loaded here.
import type { Tray } from 'electrobun/bun/tray';

type TrayMenu = Parameters<Tray['setMenu']>[0];

/** The window closed: the app quits, goes on in the tray, or stays as macOS apps do (the Dock icon opens it again). */
export type OnClose = 'quit' | 'tray' | 'stay';

export function onWindowClosed({ platform, running }: { platform: NodeJS.Platform; running: number }): OnClose {
  if (platform === 'darwin') return 'stay';
  return running > 0 ? 'tray' : 'quit';
}

/** The question a quit with running tasks asks, and what each answer does. */
export const QUIT_BUTTONS = ['Stop Them and Quit', 'Keep Them Running', 'Cancel'] as const;
export type QuitChoice = 'stop' | 'hide' | 'cancel';

export function quitQuestion(running: number): { message: string; detail: string } {
  return {
    message: running === 1 ? 'A task is running.' : `${running} tasks are running.`,
    detail: 'Stop them now, and each resumes from the same step next time; or keep them running with the window closed, and Claudestrator tells you when one needs you.',
  };
}

/** The button picked (its index; Escape or closing the box is Cancel). */
export function quitChoice(response: number): QuitChoice {
  return response === 0 ? 'stop' : response === 1 ? 'hide' : 'cancel';
}

/** The tray icon's menu, while the window is closed. */
export type TrayAction = 'show' | 'quit';

export function trayMenu(running: number): TrayMenu {
  return [
    { type: 'normal', label: running === 1 ? '1 task running' : `${running} tasks running`, enabled: false },
    { type: 'divider' },
    { type: 'normal', label: 'Show Claudestrator', action: 'show' },
    { type: 'normal', label: 'Quit Claudestrator', action: 'quit' },
  ];
}

/** A tray click's action, when it is one of the menu's. */
export function trayAction(event: unknown): TrayAction | null {
  const data = typeof event === 'object' && event !== null ? (event as { data?: { action?: unknown } }).data : undefined;
  const action = data && data.action;
  return action === 'show' || action === 'quit' ? action : null;
}
