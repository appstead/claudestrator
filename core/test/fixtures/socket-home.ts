import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * A new folder to be a test's home when a socket is made under it: in /tmp on macOS and Linux, short enough for the
 * socket's path. Under macOS's own temp folder the path is too long, and the socket goes to the shared temp folder by
 * its name alone, where two runs of the suite at once take each other's.
 */
export function socketHome(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', prefix)));
}
