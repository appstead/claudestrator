// Every host loads every script of the dashboard page, in one order: one a host leaves out (stream.js did) loads
// nowhere there, and the screens that use it never register.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { createRequire } from 'module';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const { pageScripts, builtPageScripts } = createRequire(__filename)(path.join(ROOT, 'scripts', 'page-scripts.cjs')) as {
  pageScripts: (root: string) => { vscode: string[]; jetbrains: string[]; desktop: string[] };
  builtPageScripts: (root: string) => string[];
};

test('page: every host lists every script of core/page, in the same order', () => {
  const hosts = pageScripts(ROOT);
  assert.deepEqual(hosts.jetbrains, hosts.vscode, 'PageHtml.kt SCRIPTS, panel.ts PAGE_SCRIPTS');
  assert.deepEqual(hosts.desktop, hosts.vscode, 'desktop/src/view/index.html, panel.ts PAGE_SCRIPTS');
  assert.deepEqual([...hosts.vscode].sort(), builtPageScripts(ROOT).sort(), 'core/page/*.ts but telegram.ts, panel.ts PAGE_SCRIPTS');
});
