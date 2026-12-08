// Files Claudestrator writes into folders a clone can carry (.claudestrator/prompts, .claude/skills, a library's
// prompts): a link in one of them does not lead the write elsewhere.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';
import * as backups from '../src/backup';
import * as libraries from '../src/library';
import { writeBelow } from '../src/files';
import { addSkill } from '../src/skills';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const posix = process.platform !== 'win32';

test('files: writeBelow writes where the path says, a link as the base is fine, and the file is replaced, not written through', { skip: !posix }, async () => {
  const real = tmp('cs-below-');
  const base = path.join(tmp('cs-below-link-'), 'dotfiles');
  fs.symlinkSync(real, base);
  await writeBelow({ base, rel: 'prompts/a.md', text: 'one' });
  assert.equal(fs.readFileSync(path.join(real, 'prompts', 'a.md'), 'utf8'), 'one', 'a base that is a link to dotfiles is the base');
  // A link planted under the file's name is replaced.
  const target = path.join(tmp('cs-below-target-'), 'victim');
  fs.writeFileSync(target, 'keep');
  fs.rmSync(path.join(real, 'prompts', 'a.md'));
  fs.symlinkSync(target, path.join(real, 'prompts', 'a.md'));
  await writeBelow({ base, rel: 'prompts/a.md', text: 'two' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  assert.equal(fs.lstatSync(path.join(real, 'prompts', 'a.md')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(real, 'prompts', 'a.md'), 'utf8'), 'two');
});

test('files: writeBelow refuses a folder below the base that is a link, and makes nothing through it', { skip: !posix }, async () => {
  const base = tmp('cs-below-');
  const outside = tmp('cs-below-out-');
  fs.symlinkSync(outside, path.join(base, 'prompts'));
  await assert.rejects(writeBelow({ base, rel: 'prompts/a.md', text: 'x' }), /a link that leads somewhere else/);
  await assert.rejects(writeBelow({ base, rel: 'prompts/deep/er/a.md', text: 'x' }), /a link that leads somewhere else/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was made in the folder the link points to');
  // A link to another folder of the same base is still a link that moves the write.
  fs.mkdirSync(path.join(base, 'other'));
  fs.rmSync(path.join(base, 'prompts'));
  fs.symlinkSync(path.join(base, 'other'), path.join(base, 'prompts'));
  await assert.rejects(writeBelow({ base, rel: 'prompts/a.md', text: 'x' }), /a link/);
});

const BACKUP = `${backups.MARKER}: 1
agents:
  sec: { extends: reviewer, description: Security, instructions: { file: ./prompts/sec.md } }
files:
  ./prompts/sec.md: |
    Look for injection first.
`;

test('backup: a restore does not write an instruction file through a prompts/ folder that is a link', { skip: !posix }, async () => {
  const parsed = backups.parseBackup(BACKUP);
  assert.ok(parsed.ok);
  const home = tmp('cs-below-h-');
  const ws = tmp('cs-below-ws-');
  fs.mkdirSync(path.join(ws, config.CONFIG_DIR));
  const outside = tmp('cs-below-out-');
  fs.symlinkSync(outside, path.join(ws, config.CONFIG_DIR, config.PROMPTS_DIR));
  await assert.rejects(backups.restoreBackup({ workspace: ws, backup: parsed.backup, home }), /a link that leads somewhere else/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing landed where the link points');
  // Without the link it restores.
  const clean = tmp('cs-below-ws-');
  await backups.restoreBackup({ workspace: clean, backup: parsed.backup, home });
  assert.equal(fs.readFileSync(path.join(clean, config.CONFIG_DIR, config.PROMPTS_DIR, 'sec.md'), 'utf8'), 'Look for injection first.\n');
});

test("skills: a link in a project's skills folder does not lead a skill's files elsewhere", { skip: !posix }, async () => {
  const skillsDir = path.join(tmp('cs-below-ws-'), '.claude', 'skills');
  const outside = tmp('cs-below-out-');
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.symlinkSync(outside, path.join(skillsDir, 'claudestrator-library'));
  await assert.rejects(addSkill({ name: 'claudestrator-library', skillsDir }), /a link that leads somewhere else/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("library: moving an agent into a library does not copy its prompt through the library's prompts/ when that is a link", { skip: !posix }, async () => {
  const home = tmp('cs-below-h-');
  const ws = tmp('cs-below-ws-');
  fs.mkdirSync(path.join(ws, config.CONFIG_DIR, config.PROMPTS_DIR), { recursive: true });
  fs.writeFileSync(path.join(ws, config.CONFIG_DIR, config.PROMPTS_DIR, 'mine.md'), 'My instructions.\n');
  fs.writeFileSync(config.projectConfigFile(ws), 'agents:\n  mine: { extends: reviewer, description: Mine, instructions: { file: ./prompts/mine.md } }\n');
  const shared = path.join(ws, 'shared-agents');
  await libraries.addLibrary({ workspace: ws, home, source: shared, scope: 'project', create: true });
  const outside = tmp('cs-below-out-');
  fs.symlinkSync(outside, path.join(shared, 'prompts'));
  await assert.rejects(libraries.moveToLibrary({ workspace: ws, home, library: path.join(shared, 'library.yaml'), agents: ['mine'] }), /a link that leads somewhere else/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.match(fs.readFileSync(config.projectConfigFile(ws), 'utf8'), /mine:/, 'the agent is still the project\'s: the move was rolled back');
});
