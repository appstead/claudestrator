// A notification from the operating system, for what needs you while no window is there to say it: no buttons, only
// what happened. Its text goes to the tool as arguments, never into a script.
import { execFile } from 'child_process';

interface NotifyCommandArgs {
  platform: NodeJS.Platform;
  title: string;
  body: string;
}

/** The command that shows one here, or null where there is none. */
export function notifyCommand({ platform, title, body }: NotifyCommandArgs): [string, string[]] | null {
  if (platform === 'darwin') return ['osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body]];
  if (platform === 'linux') return ['notify-send', ['--app-name=Claudestrator', '--', title, body]];
  return null;
}

export function notify(title: string, body: string): void {
  const cmd = notifyCommand({ platform: process.platform, title, body });
  if (cmd) execFile(cmd[0], cmd[1], { timeout: 10_000 }, () => undefined);
}
