// Loaded before every test file (`node --import`): the tests' home folder is a temporary one, so nothing a test
// writes under ~ (the work directory's projects, config approvals, snapshots) lands in yours.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

if (!process.env.CS_REAL_HOME) {
  process.env.CS_REAL_HOME = os.homedir();
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-test-home-')));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Gone with the process that made it: one per test file, each run, would pile up in the temp folder.
  process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
}
