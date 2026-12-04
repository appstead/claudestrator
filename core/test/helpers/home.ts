// Loaded before every test file (`node --import`): the tests' home folder and temp folder are ones of their own, so
// nothing a test writes under ~ (the work directory's projects, config approvals, snapshots) lands in yours, and the
// folders the tests make in the temp folder go with the run.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

if (!process.env.CS_REAL_HOME) {
  process.env.CS_REAL_HOME = os.homedir();
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-test-home-')));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Every `os.tmpdir()` of the run, the processes the tests start included, is under this one.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-test-tmp-')));
  process.env.TMPDIR = tmp;
  process.env.TMP = tmp;
  process.env.TEMP = tmp;
  // Gone with the process that made them: one per run would pile up in the temp folder.
  process.on('exit', () => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}
