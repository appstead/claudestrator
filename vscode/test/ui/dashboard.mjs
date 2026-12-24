// The dashboard in a real browser (`npm run test:ui`; not part of `npm test`, it needs Chrome): the preview harness,
// with the real Orchestrator, panel handlers and engine, in headless Chrome over the DevTools protocol. A throwaway
// HOME, so none of your logins, MCP servers or tokens reach it; the tools' health is set by the test, in the answers
// the page gets, so every state of gh, glab and the Linear MCP server can be drawn on one machine.
//   CHROME=/path/to/chrome when Chrome is not where it is usually installed.
import test, { after, before } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from '../../scripts/design-sync/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 4790;
const URL_ = `http://127.0.0.1:${PORT}/`;

let server;
let b;
let ws;

/** The preview harness, configured, with nothing of yours: its workspace folder once it listens. */
function startPreview() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cs-ui-home-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, PREVIEW_SETUP: '1', PREVIEW_DELAY: '50', PREVIEW_PORT: String(PORT) };
  for (const k of ['CLAUDE_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'BITBUCKET_EMAIL', 'BITBUCKET_API_TOKEN', 'ATLASSIAN_API_TOKEN']) delete env[k];
  server = spawn(process.execPath, [path.join(ROOT, 'dist', 'vscode', 'test', 'harness', 'server.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    server.on('exit', (code) => reject(new Error(`the preview exited (${code}): ${out}`)));
    server.stdout.on('data', (d) => {
      out += String(d);
      const m = out.match(/workspace: (\S+)/);
      if (m) resolve(m[1]);
    });
  });
}

const until = async (expr, what, ms = 20000) => {
  for (let t = 0; t < ms; t += 100) {
    if (await b.eval(expr)) return;
    await b.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}: ${(await b.eval(`document.body.innerText.slice(0, 600)`)) || ''}`);
};

/** The tools' health as the page will be told it, merged into every answer that carries it. */
const HEALTH = `(() => {
  window.__health = {};
  window.__overview = {};
  window.addEventListener('message', (e) => {
    const m = e.data, d = m && m.data;
    if (!(m && m.type === 'res' && d && typeof d === 'object')) return;
    if (d.claude && d.git && d.gh) Object.assign(d, window.__health);
    if (d.health && !d.health.checking) Object.assign(d.health, window.__health);
    if ('hasConfig' in d) Object.assign(d, window.__overview);
  }, true);
  return true;
})()`;

/** The text of what `expr` finds, its runs of white space as one space (block elements break the lines). */
const textOf = (expr) => b.eval(`((${expr}) || {}).innerText?.replace(/\\s+/g, ' ') || ''`);

const cli = (ok, installed = ok, account = 'ann') => ({ ok, installed, version: installed ? '1.0' : undefined, account: ok ? account : undefined, error: ok ? undefined : installed ? 'not logged in' : 'not installed' });
const tools = (over = {}) => ({ claude: { ok: true, version: '2.1.302', path: '/bin/claude', error: undefined }, git: { ok: true, version: '2.47' }, gh: cli(true), glab: cli(false, false), atlassian: false, atlassianMcp: null, linearMcp: null, ...over });

/** Sets what the page is told about the tools, has it read the overview again, and opens `route` to draw it. */
async function setHealth(over, route = 'home') {
  await b.eval(`(async () => { window.__health = ${JSON.stringify(tools(over))}; await window.CS.loadOverview(); window.CS.go({ name: 'settings' }); window.CS.go({ name: ${JSON.stringify(route)} }); return true; })()`);
  await b.sleep(300);
}

/** What the composer says about `text`, once it has said something with `marker` in it. */
async function detect(text, marker) {
  await b.eval(`(() => { const S = window.CS.S; S.draft.text = ${JSON.stringify(text)}; S.draft.key = ''; window.CS.views.home.preview(); return true; })()`);
  const region = `document.querySelector('[data-region="detect"]')`;
  await until(`(${region} && ${region}.innerText.replace(/\\s+/g, ' ').includes(${JSON.stringify(marker)}))`, `"${marker}" for ${text}`);
  await b.sleep(100);
  return textOf(region);
}

/**
 * Has the page's requests in `answers` answered here, not by the host, while `fn` runs: a window of the computer's own
 * (a folder or a file to pick), a sign-in. `fn` is given what was asked, as [method, params].
 */
async function answering(answers, fn) {
  await b.eval(`(() => {
    const answers = ${JSON.stringify(answers)}, real = window.fetch;
    window.__asked = [];
    window.__realFetch = real;
    window.fetch = (url, init) => {
      const m = init && init.body && String(url).startsWith('/rpc') ? JSON.parse(init.body) : {};
      if (!(m.method in answers)) return real(url, init);
      window.__asked.push([m.method, m.params ?? null]);
      setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'res', id: m.id, ok: true, data: answers[m.method] ?? undefined } })));
      return Promise.resolve(new Response('{}'));
    };
    return true;
  })()`);
  try {
    await fn(() => b.eval('window.__asked'));
  } finally {
    await b.eval(`window.fetch = window.__realFetch; true`);
  }
}

const press = (sel) => b.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('not there: ' + ${JSON.stringify(sel)}); el.click(); return true; })()`);
/** Types `value` in the field, as a person does: an input and, on leaving it, a change. */
const typeIn = (sel, value) => b.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);

before(async () => {
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'ignore' });
  ws = await startPreview();
  // Origins on GitHub and GitLab: the composer finds the forge of an issue reference by them.
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/api.git'], { cwd: path.join(ws, 'api') });
  execFileSync('git', ['remote', 'add', 'origin', 'git@gitlab.com:acme/web.git'], { cwd: path.join(ws, 'web') });
  b = await launch({ port: 9340, profile: mkdtempSync(path.join(os.tmpdir(), 'cs-ui-chrome-')), width: 1280, height: 900 });
  await b.goto(URL_);
  await b.eval('sessionStorage.clear(); true');
  await b.goto(URL_);
  await b.eval(HEALTH);
  await until('!!(window.CS && window.CS.S.overview)', 'the dashboard');
  await setHealth({});
  await b.eval(`window.CS.go({ name: 'home' }); true`);
  await until(`!!document.querySelector('[data-region="detect"]')`, 'the composer');
});

after(() => {
  if (b) b.close();
  if (server) server.kill();
});

test('composer: a GitHub issue is named with its project and task id, and a gh that is not ready says so', async () => {
  const ready = await detect('acme/api#12', 'GitHub issue');
  assert.match(ready, /GitHub issue acme\/api#12/);
  assert.match(ready, /api-12/);
  assert.doesNotMatch(ready, /GitHub CLI is not ready/);

  await setHealth({ gh: cli(false, true) });
  const notReady = await detect('acme/api#12', 'GitHub CLI is not ready');
  assert.match(notReady, /GitHub CLI is not ready \(not logged in\): run gh auth login/);
});

test('composer: a GitLab issue link, and a glab that is not there', async () => {
  await setHealth({ glab: cli(false, false) });
  const text = await detect('https://gitlab.com/acme/web/-/issues/3', 'GitLab issue');
  assert.match(text, /GitLab issue acme\/web#3/);
  assert.match(text, /web-3/);
  assert.match(text, /GitLab CLI is not ready \(not installed\): run glab auth login/);
});

test('composer: a Linear issue link, with and without a Linear MCP server', async () => {
  await setHealth({ linearMcp: null });
  const without = await detect('https://linear.app/acme/issue/ENG-12/dark-mode', 'Linear issue');
  assert.match(without, /Linear issue ENG-12/);
  assert.match(without, /Linear is not connected: add its MCP server \( ?claude mcp add --transport http linear https:\/\/mcp\.linear\.app\/mcp ?\) and sign in/);
  assert.doesNotMatch(without, /Jira\/Confluence is not connected/, 'not a Jira ticket');

  await setHealth({ linearMcp: 'linear' });
  const connected = await detect('https://linear.app/acme/issue/ENG-12/dark-mode', 'ENG-12');
  await until(`!document.querySelector('[data-region="detect"]').innerText.replace(/\\s+/g, ' ').includes('Linear is not connected')`, 'the warning gone');
  assert.match(connected, /Linear issue ENG-12/);
});

test('composer: #12 with repos on two forges asks which project; a Jira key still asks for Jira', async () => {
  const ambiguous = await detect('#12', 'names no one project');
  assert.match(ambiguous, /#12 names no one project: the repos are in acme\/api \(github\.com\), acme\/web \(gitlab\.com\)/);
  const jira = await detect('PROJ-7', 'Jira issue');
  assert.match(jira, /Jira issue PROJ-7/);
  assert.match(jira, /Jira\/Confluence is not connected/);
  assert.doesNotMatch(jira, /GitHub CLI|GitLab CLI|Linear is not connected/);
});

test('composer: a pull request link picks PR review, says what it will do, and what is missing to read it', async () => {
  await setHealth({ gh: cli(true), bitbucket: false });
  const pr = await detect('https://github.com/acme/api/pull/12', 'Pull request');
  assert.match(pr, /Pull request acme\/api#12 → api-pr-12/);
  assert.match(pr, /reviewer → you decide → review posted to the PR/);
  assert.doesNotMatch(pr, /draft PRs|commit/, 'it changes nothing in the repo');
  assert.equal(await b.eval(`window.CS.S.draft.scenario`), 'auto', 'picked by the link, not by you');
  assert.equal(await b.eval(`window.CS.views.home.detected`), 'pr-review');

  await setHealth({ gh: cli(false, true) });
  assert.match(await detect('https://github.com/acme/api/pull/12', 'GitHub CLI is not ready'), /GitHub CLI is not ready \(not logged in\): run gh auth login/);

  const mr = await detect('https://gitlab.com/acme/web/-/merge_requests/7', 'Merge request');
  assert.match(mr, /Merge request acme\/web!7 → web-mr-7/);
  const bb = await detect('https://bitbucket.org/acme/shop/pull-requests/3', 'Bitbucket is not connected');
  assert.match(bb, /Pull request acme\/shop#3 → shop-pr-3/);
  assert.match(bb, /no repo of this workspace has acme\/shop on bitbucket\.org as its origin/);
  assert.match(bb, /Bitbucket is not connected: add its API token/);
});

test("composer: the scenarios menu lists each by its name; what one does shows only on its ⓘ", async () => {
  await b.eval(`(async () => { window.__overview = {}; await window.CS.loadOverview(); await window.CS.go({ name: 'home' }); return true; })()`);
  await until(`!!document.querySelector('.sc-select .sc-current')`, 'the scenario picker');
  assert.equal(await b.eval(`getComputedStyle(document.querySelector('.sc-select .menu')).display`), 'none', 'closed until its button opens it');
  await b.eval(`document.querySelector('.sc-select').classList.add('open'); true`);
  const deliver = `document.querySelector('.sc-names .sc-item:has([data-id="deliver"])')`;
  assert.equal(await b.eval(`${deliver}.querySelector('.sc-pick').innerText.trim()`), 'Deliver', 'the name alone');
  const tip = `${deliver}.querySelector('.sc-tip')`;
  assert.match(await b.eval(`${tip}.textContent`), /Plan → your approval/);
  const hover = async (sel) => {
    const at = await b.eval(`(() => { const r = ${sel}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    await b.sleep(100);
  };
  await hover(`${deliver}.querySelector('.sc-pick')`);
  assert.equal(await b.eval(`getComputedStyle(${tip}).display`), 'none', 'not on the name');
  await hover(`${deliver}.querySelector('.sc-info')`);
  assert.equal(await b.eval(`getComputedStyle(${tip}).display`), 'block', 'on its ⓘ');
  await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await b.eval(`document.querySelector('.sc-select').classList.remove('open'); true`);
});

test('sync: picked repos pull their default branch, a set of them is kept, and the merged branches go once confirmed', async () => {
  // A repo of its own, with an origin on disk: main, and a branch already merged into it there.
  const g = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  const origin = path.join(ws, '..', `svc-origin-${process.pid}.git`);
  const svc = path.join(ws, 'svc');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, svc]);
  g(svc, 'checkout', '-q', '-b', 'main');
  writeFileSync(path.join(svc, 'a.txt'), 'a\n');
  g(svc, 'add', 'a.txt');
  g(svc, 'commit', '-q', '-m', 'a');
  g(svc, 'checkout', '-q', '-b', 'feat/done');
  writeFileSync(path.join(svc, 'b.txt'), 'b\n');
  g(svc, 'add', 'b.txt');
  g(svc, 'commit', '-q', '-m', 'b');
  g(svc, 'checkout', '-q', 'main');
  g(svc, 'merge', '-q', '--no-ff', '-m', 'Merge feat/done', 'feat/done');
  g(svc, 'push', '-q', '-u', 'origin', 'main', 'feat/done');
  g(svc, 'remote', 'set-head', 'origin', 'main');
  await b.eval(`(async () => { await window.CS.call('saveRepo', { name: 'svc', layer: { path: 'svc' } }); window.CS.S.ui.syncRepos = ['svc']; await window.CS.go({ name: 'sync' }); return true; })()`);
  try {
    await until(`!!document.querySelector('[data-change="sync-pick"][data-name="svc"]')`, 'the repos to pick');
    const ticked = () => b.eval(`[...document.querySelectorAll('[data-change="sync-pick"]')].filter((c) => c.checked).map((c) => c.dataset.name)`);
    assert.deepEqual(await ticked(), ['svc'], 'the repos picked last');
    assert.match(await textOf(`document.querySelector('.nav-item.active')`), /Repos & checks/, 'under Repos & checks');

    // A set: saved under a name, and picked again with one click.
    await b.eval(`document.querySelector('#sync-set-name').value = 'Services'; document.querySelector('[data-action="sync-set-save"]').click(); true`);
    await until(`!!document.querySelector('[data-action="sync-set"][data-name="Services"]')`, 'the set');
    assert.deepEqual((await b.eval(`window.CS.call('repos')`)).repoSets, { Services: ['svc'] });
    await b.eval(`document.querySelector('[data-action="sync-none"]').click(); true`);
    assert.deepEqual(await ticked(), []);
    await b.eval(`document.querySelector('[data-action="sync-set"][data-name="Services"]').click(); true`);
    assert.deepEqual(await ticked(), ['svc']);

    await b.eval(`document.querySelector('[data-action="sync-run"]').click(); true`);
    await until(`!!document.querySelector('.sync-result')`, 'the result');
    assert.match(await textOf(`document.querySelector('.sync-result')`), /main is up to date/);
    const offered = () => b.eval(`[...document.querySelectorAll('.sync-del')].map((c) => c.dataset.id + (c.checked ? '' : ' (unticked)'))`);
    assert.deepEqual(await offered(), ['svc:local:feat/done', 'svc:origin:feat/done']);

    // An untick stays when the page is drawn again; deleting asks once more first.
    await b.eval(`(() => { const c = document.querySelector('.sync-del[data-id="svc:origin:feat/done"]'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await b.eval(`window.CS.views.sync.render(); true`);
    assert.deepEqual(await offered(), ['svc:local:feat/done', 'svc:origin:feat/done (unticked)']);
    await b.eval(`document.querySelector('[data-action="sync-confirm"]').click(); true`);
    assert.equal(g(svc, 'branch', '--list', 'feat/done'), 'feat/done', 'nothing deleted before the second press');
    await b.eval(`document.querySelector('[data-action="sync-delete"]').click(); true`);
    await until(`!!document.querySelector('.sync-branch.gone')`, 'the branch deleted');
    assert.equal(g(svc, 'branch', '--list', 'feat/done'), '', 'the local branch is gone');
    assert.match(g(svc, 'ls-remote', '--heads', 'origin', 'feat/done'), /feat\/done/, 'the unticked one on origin stays');
  } finally {
    await b.eval(`(async () => { await window.CS.call('setValue', { keyPath: ['repoSets', 'Services'], value: null }); await window.CS.call('removeRepo', { name: 'svc' }); window.CS.S.ui.syncRepos = undefined; window.CS.S.ui.syncSkip = undefined; return true; })()`);
  }
});

test("agents: an agent's MCP servers are named in its settings, a name with a space whole; none unticks it to every server", async () => {
  const mcp = async (name) => (await b.eval(`window.CS.call('config')`)).agents.find((a) => a.name === name);
  await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); return true; })()`);
  await until(`!!document.querySelector('[data-action="agent-pick"][data-name="planner"]')`, 'the agents');
  await b.eval(`document.querySelector('[data-action="agent-pick"][data-name="planner"]').click(); true`);
  const field = `document.querySelector('[data-field="mcpServers"][data-name="planner"]')`;
  await until(`!!${field}`, "the planner's servers");
  const set = (value) => b.eval(`(() => { const f = ${field}; f.value = ${JSON.stringify(value)}; f.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  try {
    await set(' claude.ai Slack ,Grafana,, ');
    await until(`(async () => true)()`, 'saved');
    for (let i = 0; i < 50 && !(await mcp('planner')).mcpServers; i++) await b.sleep(100);
    assert.deepEqual((await mcp('planner')).mcpServers, ['claude.ai Slack', 'Grafana'], 'split at commas only');
    await until(`${field} && ${field}.value === 'claude.ai Slack, Grafana'`, 'the field as saved');
    await set('');
    for (let i = 0; i < 50 && (await mcp('planner')).mcpServers; i++) await b.sleep(100);
    assert.equal((await mcp('planner')).mcpServers, undefined, 'empty: every server');

    await b.eval(`document.querySelector('[data-action="agent-pick"][data-name="developer"]').click(); true`);
    await until(`!!document.querySelector('[data-change="agent-mcp"][data-name="developer"]')`, "the developer's settings");
    assert.equal(await b.eval(`!!document.querySelector('[data-field="mcpServers"][data-name="developer"]')`), false, 'an agent without MCP servers has no list to name');
  } finally {
    await b.eval(`window.CS.call('updateAgent', { name: 'planner', patch: { mcpServers: null } })`);
  }
});

test('agents: the one you pick shows its settings beside the list; a choice there is saved, and what you unfolded stays open', async () => {
  const effort = async () => (await b.eval(`window.CS.call('config')`)).agents.find((a) => a.name === 'developer').effort;
  const title = () => b.eval(`document.querySelector('.split-side h2')?.textContent`);
  const was = await effort();
  await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); return true; })()`);
  await until(`!!document.querySelector('.split-side h2')`, 'the settings');
  assert.equal(await title(), await b.eval(`document.querySelector('.ag-row').dataset.name`), 'the first agent until you pick one');
  try {
    await b.eval(`document.querySelector('[data-action="agent-pick"][data-name="developer"]').click(); true`);
    assert.equal(await title(), 'developer');
    assert.equal(await b.eval(`[...document.querySelectorAll('.ag-open[aria-current="true"]')].map((x) => x.dataset.name).join()`), 'developer');
    await b.eval(`document.querySelector('[data-key="agent-tools"]').open = true; true`);
    const next = was === 'low' ? 'high' : 'low';
    const level = `document.querySelector('.segmented [data-field="effort"][data-value="${next}"]')`;
    await b.eval(`${level}.click(); true`);
    await until(`${level}.getAttribute('aria-pressed') === 'true'`, 'the effort as saved');
    assert.equal(await effort(), next);
    assert.equal(await title(), 'developer', 'the same agent after the save');
    assert.equal(await b.eval(`document.querySelector('[data-key="agent-tools"]').open`), true, 'still unfolded');
    await b.eval(`document.querySelector('[data-action="agent-new-open"]').click(); true`);
    assert.equal(await title(), 'New agent');
    await b.eval(`document.querySelector('.split-side .btn[data-action="agent-side-close"]').click(); true`);
    await b.eval(`document.querySelector('[data-action="agent-scenario"][data-id="deliver"]').click(); true`);
    await until(`window.CS.S.route.name === 'scenario-diagram' && window.CS.S.route.scenario === 'deliver'`, 'the scenario it plays in');
  } finally {
    await b.eval(`(async () => { window.CS.S.ui.scEdit = null; await window.CS.call('updateAgent', { name: 'developer', patch: { effort: ${JSON.stringify(was ?? null)} } }); return true; })()`);
  }
});

test('agents: with no room beside the list, the settings slide over it for the agent you pick, and Esc closes them', async () => {
  const shown = () => b.eval(`document.querySelector('.split-side').checkVisibility()`);
  await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); return true; })()`);
  await until(`!!document.querySelector('.ag-row')`, 'the agents');
  try {
    await b.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
    await until(`innerWidth === 420 && !document.querySelector('.split-side').checkVisibility()`, 'the list alone');
    await b.eval(`document.querySelector('[data-action="agent-pick"][data-name="reviewer"]').click(); true`);
    assert.equal(await shown(), true);
    assert.equal(await b.eval(`document.documentElement.scrollWidth <= innerWidth`), true, 'nothing to scroll sideways to');
    for (const type of ['keyDown', 'keyUp']) await b.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape' });
    assert.equal(await shown(), false);
  } finally {
    await b.send('Emulation.clearDeviceMetricsOverride');
  }
});

test('repos: a card opens for its fields and checks; a check is turned off at once, an edit waits for Save, and the last run shows', async () => {
  const click = (sel) => b.eval(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
  const gates = (repo) => b.eval(`window.CS.call('repos').then((r) => JSON.stringify(r.repos.find((x) => x.name === '${repo}').gates))`).then(JSON.parse);
  const card = '.rp-card:first-child';
  await b.eval(`window.CS.go({ name: 'repos' }).then(() => true)`);
  try {
    await until(`document.querySelectorAll('.rp-card').length === 2`, 'the repos');
    assert.deepEqual(await b.eval(`[...document.querySelectorAll('.rp-card')].map((x) => x.classList.contains('open')).join()`), 'true,false', 'the first one is open');
    await click('.rp-card:last-child .rp-head');
    assert.equal(await b.eval(`document.querySelectorAll('.rp-card.open').length`), 2);
    await click('.rp-card:last-child .rp-head');

    await click(`${card} [data-change="gate-on"]`);
    await until(`!!document.querySelector('${card} .rp-check.off')`, 'the check off');
    assert.deepEqual(await gates('api'), [{ name: 'lint', cmd: 'true', enabled: false }], 'saved, its command kept');
    assert.equal(await b.eval(`document.querySelector('${card} [data-action="repo-run"]').disabled`), true, 'nothing to run');
    await click(`${card} [data-change="gate-on"]`);
    await until(`!document.querySelector('${card} .rp-check.off')`, 'the check on');
    assert.deepEqual(await gates('api'), [{ name: 'lint', cmd: 'true' }]);

    await click(`${card} [data-action="repo-run"]`);
    await until(`/last time/.test(document.querySelector('${card} .rp-last').textContent)`, 'its last run');

    await click(`${card} [data-action="gate-edit"]`);
    assert.equal(await b.eval(`document.activeElement.dataset.field`), 'cmd');
    await b.eval(`(() => { const el = document.querySelector('${card} [data-field="when"]'); el.value = 'src/'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await until(`!!document.querySelector('${card} [data-action="repo-save"]')`, 'Save');
    assert.deepEqual(await gates('api'), [{ name: 'lint', cmd: 'true' }], 'not saved yet');
    await click(`${card} [data-action="repo-save"]`);
    await until(`/only if src\\/ changed/.test(document.querySelector('${card} .rp-last')?.textContent ?? '')`, 'the condition in its row');
    assert.deepEqual(await gates('api'), [{ name: 'lint', cmd: 'true', when: 'src/' }]);
    await click(`${card} [data-action="gate-add"]`);
    assert.equal(await b.eval(`document.activeElement.dataset.field`), 'name', 'a new one is typed at once');
    await click(`${card} [data-action="repo-cancel"]`);
    assert.equal(await b.eval(`document.querySelectorAll('${card} .rp-check').length`), 1);
  } finally {
    await b.eval(`window.CS.call('saveRepo', { name: 'api', layer: { gates: [{ name: 'lint', cmd: 'true' }] } }).then(() => window.CS.go({ name: 'home' })).then(() => true)`);
  }
});

test('scenarios: the list beside the one you pick, its diagram or its agents as you left it; a copy is edited, undone and left', async () => {
  const route = () => b.eval(`JSON.stringify(window.CS.S.route)`).then(JSON.parse);
  const head = () => b.eval(`document.querySelector('.sc-head h2')?.textContent`);
  const click = (sel) => b.eval(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
  await b.eval(`(async () => { window.CS.S.ui.scEdit = null; delete window.CS.S.ui.scForm; await window.CS.go({ name: 'scenarios' }); return true; })()`);
  try {
    await until(`!!document.querySelector('.dg-step')`, 'the diagram');
    assert.deepEqual([await head(), (await route()).view], ['Deliver', true], 'the first one, as a diagram, to look at');
    assert.equal(await b.eval(`document.querySelector('.dg-side').checkVisibility()`), false);
    assert.equal(await b.eval(`[...document.querySelectorAll('.dg-add')].some((x) => x.checkVisibility())`), false, 'nothing to add a step with');
    await click('.dg-step');
    assert.equal(await b.eval(`document.querySelector('.dg-side').checkVisibility()`), true, 'a step picked shows its settings');

    await click('.sc-row[data-id="audit"]');
    await until(`document.querySelector('.sc-head h2')?.textContent === 'Audit'`, 'the audit');
    await click('.sc-head [data-action="sc-edit"]');
    await until(`!!document.querySelector('.sc-main .pipe-row')`, 'its agents as chips');
    await click('.sc-row[data-id="readiness"]');
    await until(`document.querySelector('.sc-head h2')?.textContent === 'Check readiness' && !!document.querySelector('.sc-main .pipe-row')`, 'the next one as chips too');
    await click('.sc-head [data-action="sc-view-diagram"]');
    await until(`!!document.querySelector('.dg-step')`, 'its diagram');

    await click('.sc-row[data-id="deliver"]');
    await until(`document.querySelector('.sc-head h2')?.textContent === 'Deliver'`, 'Deliver');
    await click('.sc-head [data-action="diagram-copy"]');
    await until(`!!document.querySelector('[data-action="dg-save"]')`, 'the editor');
    assert.equal(await b.eval(`!!document.querySelector('.sc-list')`), false, 'the editor has the page');
    const steps = () => b.eval(`document.querySelectorAll('.dg-step').length`);
    const n = await steps();
    await click('.dg-step[data-i="1"]');
    await click('.dg-side [data-action="dg-remove"]');
    assert.equal(await steps(), n - 1);
    await click('[data-action="dg-undo"]');
    await until(`document.querySelectorAll('.dg-step').length === ${n}`, 'the step back');
    // A block from the bar, dropped on a wire, opens there what a click on it opens at the end.
    await b.eval(`(() => { const data = new DataTransfer(); const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
      const tool = document.querySelector('[data-tool="agent"]'), wire = document.querySelector('.dg-edge[data-i="0"]'); fire(tool, 'dragstart'); fire(wire, 'dragover'); fire(wire, 'drop'); fire(tool, 'dragend'); return true; })()`);
    assert.equal(await b.eval(`!!document.querySelector('.dg-edge[data-i="0"] .dg-menu')`), true, 'the menu of that wire');
    await click('[data-action="dg-back"]');
    await until(`!!document.querySelector('.sc-list')`, 'the list again');
  } finally {
    await b.eval(`(async () => { const u = window.CS.S.ui; u.diagram = null; u.diagramEdit = null; u.scEdit = null; delete u.scForm; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('tabs bar: the terminal button opens Claude Code with Claudestrator, and says so', async () => {
  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); return true; })()`);
  await until(`!!document.querySelector('.bar-terminal')`, 'the terminal button');
  assert.match(await b.eval(`document.querySelector('.bar-terminal').title`), /Claude Code in a terminal, with Claudestrator in context/);
  await b.eval(`document.querySelector('.bar-terminal').click(); true`);
  await until(`[...document.querySelectorAll('.toast')].some((t) => /Claude Code opened in a terminal, with Claudestrator in context/.test(t.textContent))`, 'the toast');
});

test("plan approval: the plan's questions are answered with the mouse and the keyboard, and the answers go to the planner", async () => {
  const QUESTIONS = [
    { question: 'Exact match or a /24 network?', default: 'exact match', options: ['a /24 network', 'a /16 network'], followUp: 'A back-office setting per operator' },
    { question: 'Log the mismatch?', default: 'yes, as a metric' },
  ];
  /** Clicks the middle of what `sel` finds, with the mouse, as a person would. */
  const mouse = async (sel) => {
    const at = await b.eval(`(() => { const el = ${sel}; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
    await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 });
    await b.sleep(100);
  };
  const taskId = await b.eval(`(async () => (await window.CS.call('start', { text: 'Bind the session to the player IP' })).taskId)()`);
  const waitingAt = async (id) => {
    for (let i = 0; i < 200; i++) {
      const d = await b.eval(`window.CS.call('task', { taskId: ${JSON.stringify(taskId)} })`);
      if (d.checkpointFull && d.checkpointFull.id === id && d.status.key !== 'running') return d;
      await b.sleep(100);
    }
    throw new Error(`timed out waiting for ${id}`);
  };
  await waitingAt('approve-plan');
  // The fake planner asks nothing: the screen is told of these questions, as a planner would ask them.
  await b.eval(`(() => {
    window.__questions = (e) => { const d = e.data && e.data.data; if (e.data && e.data.type === 'res' && d && d.taskId === ${JSON.stringify(taskId)} && d.plan && !d.answers.length) d.plan.openQuestions = ${JSON.stringify(QUESTIONS)}; };
    window.addEventListener('message', window.__questions, true);
    return true;
  })()`);
  const checkpoint = `document.querySelector('[data-region="task-checkpoint"]')`;
  const checked = (q) => b.eval(`(document.querySelector('[name="q-${q}"]:checked') || {}).value`);
  const buttons = () => b.eval(`[...${checkpoint}.querySelectorAll('[data-action="answer"]')].map((x) => x.dataset.option + (x.classList.contains('primary') ? '*' : ''))`);
  try {
    await b.eval(`window.CS.go({ name: 'task', taskId: ${JSON.stringify(taskId)} }); true`);
    await until(`!!document.querySelector('.q-choice')`, 'the questions');
    assert.equal(await checked(0), 'default', "the planner's answer, picked");
    assert.equal(await checked(1), 'default');
    assert.ok((await buttons()).includes('approve*'), 'approving goes with them');

    await mouse(`[...document.querySelectorAll('[name="q-0"]')].find((r) => r.value === 'o1').closest('label')`);
    assert.equal(await checked(0), 'o1', 'a click on the answer picks it');
    assert.deepEqual((await buttons()).filter((o) => o.startsWith('approve')), [], 'not approved past it');
    assert.ok((await buttons()).includes('change*'));
    assert.match(await textOf(`${checkpoint}.querySelector('[data-option="change"]')`), /Revise the plan with your answers/);

    // Write an answer opens a field to type in, and the field keeps what is typed while the question is drawn again.
    await mouse(`[...document.querySelectorAll('[name="q-1"]')].find((r) => r.value === 'own').closest('label')`);
    await b.send('Input.insertText', { text: 'тільки рядок у лог' });
    await b.sleep(100);
    assert.equal(await checked(1), 'own');
    assert.equal(await b.eval(`document.querySelector('#q-own-1').value`), 'тільки рядок у лог');
    assert.equal(await b.eval(`document.activeElement && document.activeElement.id`), 'q-own-1', 'still typing there');

    await mouse(`${checkpoint}.querySelector('[data-action="answer"][data-option="change"]')`);
    const d = await waitingAt('approve-plan');
    const answer = d.answers[d.answers.length - 1];
    assert.equal(answer.option, 'change');
    assert.equal(answer.feedback, 'My answers to the open questions of the plan:\n1. Exact match or a /24 network?\n   → a /16 network (my pick)\n2. Log the mismatch?\n   → тільки рядок у лог (in my words)');
  } finally {
    await b.eval(`(() => { window.removeEventListener('message', window.__questions, true); return true; })()`);
  }

  // A plan asked again: New task starts the work an answer leaves out, from where it came.
  await b.eval(`(() => { window.__questions = (e) => { const d = e.data && e.data.data; if (e.data && e.data.type === 'res' && d && d.taskId === ${JSON.stringify(taskId)} && d.plan) d.plan.openQuestions = ${JSON.stringify(QUESTIONS)}; }; window.addEventListener('message', window.__questions, true); return true; })()`);
  try {
    await b.eval(`(async () => { await window.CS.go({ name: 'home' }); await window.CS.go({ name: 'task', taskId: ${JSON.stringify(taskId)} }); return true; })()`);
    await until(`!!document.querySelector('[data-action="q-new-task"]')`, 'New task');
    assert.equal(await checked(0), 'default', 'a new plan asks anew');
    await mouse(`document.querySelector('[data-action="q-new-task"][data-q="0"]')`);
    await until(`!!document.querySelector('#composer-text') && document.querySelector('#composer-text').value.length > 0`, 'the composer, filled');
    assert.match(await b.eval(`document.querySelector('#composer-text').value`), /^A back-office setting per operator\n\nLeft out of .+ by its plan\.\nThe question there: Exact match or a \/24 network\?\nIts answer: exact match$/);
  } finally {
    await b.eval(`(async () => { window.removeEventListener('message', window.__questions, true); window.CS.S.draft.text = ''; await window.CS.call('stop', { taskId: ${JSON.stringify(taskId)} }); await window.CS.call('deleteTask', { taskId: ${JSON.stringify(taskId)} }).catch(() => {}); return true; })()`);
  }
});

test('tools: the rail says what is wrong, Home does while the rail is folded; with glab ready, a missing gh is not a problem', async () => {
  const health = `document.querySelector('[data-region="health"]')`;
  const shown = () => b.eval(`getComputedStyle(${health}).display !== 'none'`);
  await setHealth({ claude: { ok: false, error: 'not found on PATH' }, glab: cli(false, false) });
  assert.equal(await shown(), false, 'the rail says it');
  await b.eval(`document.querySelector('.rail-fold').click(); true`);
  assert.equal(await shown(), true);
  assert.equal(await b.eval(`[...${health}.querySelectorAll('.hi')].filter((e) => e.offsetParent).map((e) => e.innerText.replace(/\\s+/g, ' ').trim())[0]`), 'Claude Code not found on PATH', 'what is wrong first, not what works');
  await b.eval(`document.querySelector('.rail-fold').click(); true`);

  const rail = `document.querySelector('[data-region="rail-foot"]')`;
  await setHealth({ gh: cli(false), glab: cli(false, false) });
  assert.match(await textOf(rail), /GitHub CLI is not ready/);
  await setHealth({ gh: cli(false, false), glab: cli(true) });
  assert.doesNotMatch(await textOf(rail), /GitHub CLI is not ready/, 'glab is ready: nothing is wrong');
});

test('setup: the first run is the whole window: the tools, the repositories found, how agents work', async () => {
  await b.eval(`window.__overview = { hasConfig: false }; true`);
  const page = `document.querySelector('.first-run')`;
  try {
    await setHealth({ glab: cli(true, true, 'gl-ann') }, 'setup');
    await until(`!!${page} && ${page}.innerText.includes('GitLab CLI')`, 'the setup tools');
    assert.match(await textOf(page), /Claude Code is ready.* Git and GitHub CLI as ann and GitLab CLI as gl-ann are here too\./);
    assert.equal(await b.eval(`getComputedStyle(document.querySelector('.rail')).display`), 'none');
    assert.ok(await b.eval(`document.querySelectorAll('.fr-repo .tick:checked').length`), 'what was found is ticked');

    await setHealth({ glab: { ...cli(false, false), installed: true } }, 'setup');
    await until(`${page} && ${page}.innerText.includes('glab auth login')`, 'how to sign in to glab');
    await setHealth({ claude: { ok: false, error: 'not found on PATH' } }, 'setup');
    await until(`${page} && ${page}.innerText.includes('Claude Code is not ready')`, 'what is missing');
    assert.match(await textOf(page), /not found on PATH\. Install it from docs\.claude\.com/);
    await b.eval(`${page}.querySelector('[data-action="setup-skip"]').click(); true`);
    await until(`!!document.querySelector('.home-unset')`, 'Home, which says it is not set up');
  } finally {
    await b.eval(`window.__overview = {}; window.CS.S.ui.setupSkipped = undefined; true`);
  }
});

test('integrations: Bitbucket is set up with an email and a token, which the page never shows, and forgotten again', async () => {
  const card = `(document.querySelector('#sec-bitbucket') || {}).innerText?.replace(/\\s+/g, ' ') || ''`;
  await b.eval(`window.CS.S.ui.integrationsOpen = {}; window.CS.go({ name: 'mcp' }); true`);
  await until(`${card}.includes('Bitbucket')`, 'the Bitbucket card');
  assert.match(await b.eval(card), /Bitbucket Not connected Connect/);
  assert.equal(await b.eval(`!!document.querySelector('#bb-email')`), false, 'folded to its name and status');
  await b.eval(`document.querySelector('#sec-bitbucket [data-action="integ-fold"]').click(); true`);
  await until(`!!document.querySelector('#bb-email')`, 'the card open');
  assert.equal(await b.eval(`!!document.querySelector('[data-action="bb-test"]')`), false, 'nothing to test yet');

  await b.eval(`(() => { document.querySelector('#bb-email').value = 'ci@acme.com'; document.querySelector('#bb-token').value = 'bb-ui-secret-123'; document.querySelector('[data-action="bb-save"]').click(); return true; })()`);
  await until(`!!document.querySelector('[data-action="bb-forget"]')`, 'the token saved');
  assert.match(await b.eval(card), /API token saved/);
  assert.match(await b.eval(card), /Bitbucket API token of ci@acme\.com/);
  assert.equal(await b.eval(`document.querySelector('#bb-email').value`), 'ci@acme.com');
  assert.equal(await b.eval(`!!document.querySelector('[data-action="bb-test"]')`), true);
  assert.equal(await b.eval(`document.documentElement.outerHTML.includes('bb-ui-secret-123')`), false, 'the token is not in the page');
  const settings = await b.eval(`window.CS.call('settings')`);
  assert.deepEqual(settings.bitbucket, { email: 'ci@acme.com', hasToken: true, fromEnv: false, connected: true });

  await b.eval(`document.querySelector('[data-action="bb-forget"]').click(); true`);
  await until(`!document.querySelector('[data-action="bb-forget"]')`, 'the token forgotten');
  assert.match(await b.eval(card), /Bitbucket Not connected/);
  assert.equal(await b.eval(`!!document.querySelector('[data-action="bb-test"]')`), false);
});

test('integrations: what you type stays in its field, with the caret, while the page is drawn anew; it is in no markup, and leaving forgets it', async () => {
  await b.eval(`window.CS.go({ name: 'mcp', section: 'atlassian' }); true`);
  await until(`!!document.querySelector('#at-token')`, 'the Jira form');
  const type = async (sel, text) => {
    await b.eval(`document.querySelector(${JSON.stringify(sel)}).focus(); true`);
    await b.send('Input.insertText', { text });
  };
  const redraw = (said) => b.eval(`(() => { const v = window.CS.views.mcp; v.m = { ...v.m, error: ${JSON.stringify(said)} }; v.render(); return document.querySelector('.mcp-page').innerText.includes(${JSON.stringify(said)}); })()`);
  const at = () => b.eval(`(() => { const a = document.activeElement; return [a.id || a.dataset.draft, a.value, a.selectionStart]; })()`);

  await type('#at-site', 'acme.atlassian.net');
  await type('#at-token', 'sekret-token');
  await b.eval(`document.activeElement.setSelectionRange(3, 3); true`);
  assert.equal(await redraw('first'), true, 'the page was drawn anew');
  assert.deepEqual(await at(), ['at-token', 'sekret-token', 3]);
  assert.equal(await b.eval(`document.querySelector('#at-site').value`), 'acme.atlassian.net');
  assert.equal(await b.eval(`document.documentElement.outerHTML.includes('sekret-token') || JSON.stringify([window.CS.S, { ...localStorage }, { ...sessionStorage }]).includes('sekret-token')`), false);

  // A field saved on leaving it: not by a redraw halfway, and once you leave it though the browser saw no change since.
  const projects = '[data-draft="mcp:atlassian:projects"]';
  await answering({ setValue: null }, async (asked) => {
    await type(projects, 'CP, O');
    await redraw('second');
    assert.deepEqual(await at(), ['mcp:atlassian:projects', 'CP, O', 5]);
    assert.deepEqual(await asked(), [], 'nothing is saved halfway');
    await b.eval(`document.activeElement.blur(); true`);
    assert.deepEqual(await asked(), [['setValue', { keyPath: ['jira', 'allowedProjects'], value: ['CP', 'O'] }]]);
  });

  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); await window.CS.go({ name: 'mcp', section: 'atlassian' }); return true; })()`);
  await until(`!!document.querySelector('#at-token')`, 'the Jira form again');
  assert.deepEqual(await b.eval(`[document.querySelector('#at-token').value, document.querySelector('#at-site').value]`), ['', '']);
});

test('permissions: a reason to deny stays, with the caret, when another request arrives, and goes with its answer', async () => {
  const request = (requestId) => ({ requestId, taskId: 'T-9', agent: 'developer', repo: requestId, tool: 'Bash', input: { command: 'make' } });
  const ask = (...ids) => b.eval(`(async () => { window.__overview.permissions = ${JSON.stringify(ids.map(request))}; await window.CS.loadOverview(); return document.querySelectorAll('.perm-card').length; })()`);
  try {
    await b.eval(`window.CS.go({ name: 'home' }).then(() => true)`);
    assert.equal(await ask('api'), 1);
    await press('[data-action="perm-why"][data-id="api"]');
    await b.send('Input.insertText', { text: 'use npm ci' });
    await b.eval(`document.activeElement.setSelectionRange(4, 4); true`);
    assert.equal(await ask('api', 'web'), 2);
    assert.deepEqual(await b.eval(`[document.activeElement.dataset.draft, document.activeElement.value, document.activeElement.selectionStart]`), ['why:api', 'use npm ci', 4]);
    assert.equal(await b.eval(`document.querySelectorAll('.perm-why').length`), 1);
    await answering({ permission: null }, async (asked) => {
      await press('[data-action="perm-why-send"]');
      assert.deepEqual(await asked(), [['permission', { requestId: 'api', allow: false, message: 'use npm ci' }]]);
    });
    await b.sleep(100);
    await ask('web', 'api');
    assert.equal(await b.eval(`document.querySelectorAll('.perm-why').length`), 0);
  } finally {
    await b.eval(`(async () => { delete window.__overview.permissions; await window.CS.loadOverview(); return true; })()`);
  }
});

test('a file over a screen that takes none is refused, so no browser opens it in the place of the page', async () => {
  await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); return true; })()`);
  const over = (what) => b.eval(`(() => { const d = new DataTransfer(); ${what}; return document.querySelector('#app').dispatchEvent(new DragEvent('dragover', { dataTransfer: d, bubbles: true, cancelable: true })); })()`);
  assert.equal(await over(`d.items.add(new File(['x'], 'x.html'))`), false);
  assert.equal(await over(`d.setData('text/plain', 'x')`), true, 'text over a field is left to the browser');
});

test('keyboard: every link of every screen is in reach of Tab, inside no button, and Enter does what a click does', async () => {
  for (const name of ['home', 'tasks', 'agents', 'scenarios', 'repos', 'plugins', 'mcp', 'phone', 'settings', 'newtask', 'setup']) {
    await b.eval(`(async () => { await window.CS.go({ name: ${JSON.stringify(name)} }); return true; })()`);
    await b.sleep(200);
    assert.deepEqual(await b.eval(`[...document.querySelectorAll('a[data-action], a[data-href]')].filter((a) => a.tabIndex < 0 || a.parentElement.closest('button, a, [role="button"], summary')).map((a) => a.outerHTML)`), [], name);
  }
  await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); return true; })()`);
  await until(`!!document.querySelector('a[data-action="nav"][data-name="scenarios"]')`, 'the link to the scenarios');
  await b.eval(`document.querySelector('a[data-action="nav"][data-name="scenarios"]').focus(); true`);
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await until(`window.CS.S.route.name.startsWith('scenario')`, 'the scenarios');
});

test('integrations: Jira & Confluence and Bitbucket are folded to their status until you open one; a link to a card opens it', async () => {
  const opened = (id) => `document.querySelector('#sec-${id} [data-action="integ-fold"]').getAttribute('aria-expanded') === 'true'`;
  await b.eval(`window.CS.S.ui.integrationsOpen = {}; window.CS.go({ name: 'mcp' }); true`);
  await until(`!!document.querySelector('#sec-atlassian')`, 'the Jira card');
  assert.equal(await b.eval(`!!document.querySelector('#at-site') || !!document.querySelector('#bb-email')`), false, 'no fields while folded');
  assert.match(await b.eval(`document.querySelector('#sec-atlassian').innerText`), /Jira and Confluence\s+Not connected/, 'the status shows folded');

  await b.eval(`document.querySelector('#sec-atlassian [data-action="integ-fold"]').click(); true`);
  await until(`!!document.querySelector('#at-site')`, 'the Jira card open');
  assert.equal(await b.eval(opened('bitbucket')), false, 'the other stays folded');
  assert.deepEqual(await b.eval('window.CS.S.ui.integrationsOpen'), { atlassian: true }, 'kept for the next time');
  await b.eval(`document.querySelector('#sec-atlassian [data-action="integ-fold"]').click(); true`);
  await until(`!document.querySelector('#at-site')`, 'the Jira card folded');

  await b.eval(`window.CS.go({ name: 'mcp', section: 'bitbucket' }); true`);
  await until(`!!document.querySelector('#bb-email')`, 'the card a link names, open');
  await b.eval(`window.CS.S.ui.integrationsOpen = {}; true`);
});

test('task list: an issue task gets a chip with its reference that opens the issue', async () => {
  const chip = await b.eval(`window.CS.sourceChip({ kind: 'github', label: 'acme/api#12', url: 'https://github.com/acme/api/issues/12' })`);
  assert.match(chip, /^<a class="chip link-chip" data-action="open-url" data-url="https:\/\/github\.com\/acme\/api\/issues\/12"/);
  assert.ok(chip.includes(await b.eval(`window.CS.icon('issue')`)), 'the issue icon');
  assert.match(chip, /acme\/api#12<\/a>$/);
  for (const kind of ['gitlab', 'linear']) assert.ok((await b.eval(`window.CS.sourceChip({ kind: '${kind}', label: 'x' })`)).includes(await b.eval(`window.CS.icon('issue')`)), kind);
  assert.ok((await b.eval(`window.CS.sourceChip({ kind: 'jira', label: 'CP-1' })`)).includes(await b.eval(`window.CS.icon('jira')`)), 'Jira keeps its own');
});

/**
 * A button pressed while its region is drawn anew (an agent's push lands, a task card moves): with the mouse, through
 * Chrome's input, as a person clicks. Reports whether the page heard the click, and what the region shows after.
 */
async function clickWhileRedrawn() {
  await b.eval(`(() => {
    window.__clicks = 0;
    window.CS.actions['ui-probe'] = () => void window.__clicks++;
    document.getElementById('ui-probe-host')?.remove();
    document.body.insertAdjacentHTML('beforeend', '<div id="ui-probe-host" data-region="ui-probe" style="position:fixed;top:0;left:0;z-index:9999"></div>');
    window.CS.patch('ui-probe', '<button data-action="ui-probe" style="width:120px;height:40px">one</button>');
    return true;
  })()`);
  const at = { x: 60, y: 20, button: 'left', clickCount: 1 };
  await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
  await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at });
  await b.eval(`window.CS.patch('ui-probe', '<button data-action="ui-probe" style="width:120px;height:40px">two</button>'); true`);
  await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
  await b.sleep(50);
  const result = { clicks: await b.eval('window.__clicks'), text: await textOf(`document.querySelector('[data-region="ui-probe"]')`) };
  await b.eval(`document.getElementById('ui-probe-host').remove(); delete window.CS.actions['ui-probe']; true`);
  return result;
}

test('clicks: a button whose region is drawn anew between the press and the release still gets the click', async () => {
  const r = await clickWhileRedrawn();
  assert.equal(r.clicks, 1, 'the click went through');
  assert.equal(r.text, 'two', 'and the region shows what it was drawn with, once the click is done');
});

/** A task as the overview lists it, running or finished. */
const card = (taskId, title, running) => ({
  taskId, title, source: null, scenario: 'deliver', checkpoint: null, live: null, error: null, stopReason: undefined, round: 1, maxRounds: 2,
  status: running ? { key: 'running', label: 'Running', tone: 'accent', group: 'running', resumable: false } : { key: 'done', label: 'Done', tone: 'ok', group: 'done', resumable: false },
  phase: running ? 'agents' : 'done', outcome: undefined, prs: {}, branch: null, repos: [], cost: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: new Date().toISOString(), progress: { done: 0, total: 1 }, mini: [],
});
/** The tasks with a tab, in the order the strip shows them. */
const tabs = () => b.eval(`[...document.querySelectorAll('.task-tabs .task-tab')].map((t) => t.dataset.id)`);

test('PR review: Fix in terminal on its question finishes it and opens the terminal in one click, without what you unticked', async () => {
  const taskId = await b.eval(`(async () => (await window.CS.call('start', { text: 'Stand in for a review' })).taskId)()`);
  const review = { url: 'https://github.com/acme/api/pull/12', repo: 'api', head: 'feat/cap', items: [
    { id: '0.0', agent: 'reviewer', severity: 'major', problem: 'no cap', inline: false },
    { id: '0.1', agent: 'reviewer', severity: 'minor', problem: 'a name', inline: false },
  ] };
  const asks = { source: { kind: 'pr', label: 'acme/api#12', url: review.url }, status: { key: 'waiting', label: 'Post the review', tone: 'warn', group: 'attention', resumable: false }, checkpointFull: { id: 'post-review', options: ['post', 'skip'], at: 'then' }, checkpointContext: { format: 'markdown', text: 'x', review } };
  const over = { ...asks, status: { key: 'done', label: 'Reviewed', tone: 'ok', group: 'done', resumable: false }, checkpointFull: null, checkpointContext: null, outcome: 'completed' };
  // The screen of a review in place of the task's own; what the button asks is answered here, and kept.
  await b.eval(`(() => {
    window.__asked = [];
    window.__screen = ${JSON.stringify(asks)};
    window.__review = (e) => { const d = e.data && e.data.data; if (e.data && e.data.type === 'res' && d && d.taskId === ${JSON.stringify(taskId)} && 'checkpointFull' in d) Object.assign(d, window.__screen); };
    window.addEventListener('message', window.__review, true);
    window.__fetch = window.fetch;
    window.fetch = (url, o) => {
      const m = o && o.body ? JSON.parse(o.body) : {};
      if (m.method !== 'answer' && m.method !== 'fixReview') return window.__fetch.call(window, url, o);
      window.__asked.push([m.method, m.params]);
      if (m.method === 'answer') window.__screen = ${JSON.stringify(over)};
      setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'res', id: m.id, ok: true } })));
      return Promise.resolve();
    };
    return true;
  })()`);
  try {
    await b.eval(`(async () => { await window.CS.go({ name: 'task', taskId: ${JSON.stringify(taskId)} }); return true; })()`);
    const button = `document.querySelector('.checkpoint [data-action="fix-review-terminal"]')`;
    await until(`!!${button}`, 'the button on the question');
    await b.eval(`document.querySelector('[data-change="rv-pick"][data-id="0.1"]').click(); true`);
    const at = await b.eval(`(() => { const el = ${button}; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await b.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
    await until(`window.__asked.length === 2`, 'the answer and the fix');
    assert.deepEqual(await b.eval('window.__asked'), [
      ['answer', { taskId, checkpointId: 'post-review', option: 'skip', at: 'then', omit: ['0.1'] }],
      ['fixReview', { taskId, model: 'opus', effort: 'high' }],
    ]);
    await until(`!document.querySelector('.checkpoint') && /The review is done/.test(document.querySelector('#view').innerText)`, 'the review finished on its screen');
  } finally {
    await b.eval(`(async () => { window.fetch = window.__fetch; window.removeEventListener('message', window.__review, true); await window.CS.call('stop', { taskId: ${JSON.stringify(taskId)} }).catch(() => undefined); window.CS.S.ui.taskTabs = []; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('task tabs: none for tasks from before; "Open in Tab" adds one, a drag reorders them, × closes one', async () => {
  const tasks = [card('t-a', 'Alpha', true), card('t-b', 'Beta', false), card('t-c', 'Gamma', true)];
  await b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify(tasks)}, sections: [] }; window.CS.S.ui.taskTabs = []; await window.CS.loadOverview(); await window.CS.go({ name: 'settings' }); return true; })()`);
  assert.equal(await b.eval(`!!document.querySelector('.task-tab')`), false, 'tasks from before the page loaded open no tab by themselves');

  // As the host sends it for the menu's Open in Tab.
  for (const id of ['t-a', 't-b', 't-c']) {
    await b.eval(`window.dispatchEvent(new MessageEvent('message', { data: { type: 'navigate', route: { name: 'task', taskId: '${id}', tab: true } } })); true`);
    await until(`document.querySelectorAll('.task-tabs .task-tab').length && [...document.querySelectorAll('.task-tab')].some((t) => t.dataset.id === '${id}')`, `the tab of ${id}`);
  }
  assert.deepEqual(await tabs(), ['t-a', 't-b', 't-c']);
  assert.equal(await b.eval(`window.CS.S.route.tab`), undefined, 'the route keeps no tab flag');
  assert.match(await textOf(`document.querySelector('.task-tab[data-id="t-b"]')`), /Beta/);

  // Gamma dropped on the left half of Alpha goes first.
  await b.eval(`(() => {
    const at = (id) => document.querySelector('.task-tab[data-id="' + id + '"]');
    const dt = new DataTransfer();
    const r = at('t-a').getBoundingClientRect();
    const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + 2 }));
    fire(at('t-c'), 'dragstart');
    fire(at('t-a'), 'dragover');
    fire(at('t-a'), 'drop');
    fire(at('t-c'), 'dragend');
    return true;
  })()`);
  assert.deepEqual(await tabs(), ['t-c', 't-a', 't-b']);

  await b.eval(`document.querySelector('.task-tab[data-id="t-a"] .tab-x').click(); true`);
  assert.deepEqual(await tabs(), ['t-c', 't-b']);
  assert.deepEqual(await b.eval(`window.CS.S.ui.taskTabs`), ['t-c', 't-b'], 'kept for the next time the page loads');

  // A task deleted since loses its tab.
  await b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify([tasks[1]])}, sections: [] }; await window.CS.loadOverview(); return true; })()`);
  assert.deepEqual(await tabs(), ['t-b']);

  await b.eval(`(async () => { window.__overview = {}; window.CS.S.ui.taskTabs = []; await window.CS.loadOverview(); return true; })()`);
});

test('task tabs: a task that starts gets one, over its screen and beside its own tabs; closed, it stays closed while the task goes on', async () => {
  const old = card('t-a', 'Alpha', true);
  const fresh = { ...card('t-new', 'A long title that the tab cuts short, told whole on hover', true), scenarioLabel: 'PR review', createdAt: new Date().toISOString(), repos: ['api'], branch: 'feat/x' };
  const show = (tasks) => b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify(tasks)}, sections: [] }; await window.CS.loadOverview(); return true; })()`);
  await b.eval(`(async () => { window.CS.S.ui.taskTabs = []; await window.CS.go({ name: 'settings' }); return true; })()`);
  await show([old]);
  await show([fresh, old]);
  assert.deepEqual(await tabs(), ['t-new']);
  assert.match(await b.eval(`document.querySelector('.task-tab .tab-open').title`), /^A long title that the tab cuts short, told whole on hover\nt-new · Running\nScenario: PR review\nRepos: api\nBranch: feat\/x$/);

  await b.eval(`document.querySelector('.task-tab .tab-x').click(); true`);
  await show([{ ...fresh, status: { key: 'waiting', label: 'Approve the plan', tone: 'you', group: 'attention', resumable: false } }, old]);
  await show([fresh, old]);
  assert.deepEqual(await tabs(), []);

  await b.eval(`(async () => { window.__overview = {}; window.CS.S.ui.taskTabs = []; await window.CS.loadOverview(); return true; })()`);
  // A real one, on its own screen: its tab is over the screen, and the screen keeps its own tabs.
  const taskId = await b.eval(`(async () => (await window.CS.call('start', { text: 'Give the round a cap' })).taskId)()`);
  await b.eval(`(async () => { await window.CS.loadOverview(); await window.CS.go({ name: 'task', taskId: ${JSON.stringify(taskId)} }); return true; })()`);
  await until(`document.querySelectorAll('.task-head .tabs button').length > 3`, "the screen's own tabs");
  await until(`!!document.querySelector('.task-tabs .task-tab[data-id=${JSON.stringify(taskId)}]')`, 'the tab of the task that started');
  assert.equal(await b.eval(`document.querySelector('.task-tabs').getBoundingClientRect().bottom <= document.querySelector('.task-page').getBoundingClientRect().top + 1`), true);
  if (process.env.TABS_SHOT) {
    const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(process.env.TABS_SHOT, Buffer.from(data, 'base64'));
  }
  await b.eval(`(async () => { window.CS.S.ui.taskTabs = []; await window.CS.go({ name: 'home' }); return true; })()`);
});

test('task tabs: ⌘-click on a task of the rail opens it in a tab; a plain click opens it alone', async () => {
  const tasks = [card('t-a', 'Alpha', true), card('t-b', 'Beta', false)];
  const sections = [{ key: 'ungrouped', kind: 'ungrouped', label: 'Ungrouped', taskIds: ['t-a', 't-b'] }];
  await b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify(tasks)}, sections: ${JSON.stringify(sections)} }; window.CS.S.ui.taskTabs = []; window.CS.S.ui.treeOpen = { finished: true, ungrouped: true }; await window.CS.loadOverview(); await window.CS.go({ name: 'home' }); return true; })()`);
  /** Clicks a task of the rail with the mouse; `modifiers` 4 is ⌘ (Meta). */
  const click = async (id, modifiers = 0) => {
    const at = await b.eval(`(() => { const r = document.querySelector('.tree-task[data-id="${id}"]').getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()`);
    const ev = { x: at.x, y: at.y, button: 'left', clickCount: 1, modifiers };
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...ev });
    await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...ev });
    await b.sleep(150);
  };
  await click('t-a');
  assert.deepEqual(await tabs(), [], 'a plain click opens no tab');
  await until(`!!document.querySelector('.tree-task[data-id="t-b"]')`, 'the rail again');
  await click('t-b', 4);
  await until(`document.querySelectorAll('.task-tabs .task-tab').length === 1`, 'the tab');
  assert.deepEqual(await tabs(), ['t-b']);

  await b.eval(`(async () => { window.__overview = {}; window.CS.S.ui.taskTabs = []; await window.CS.loadOverview(); return true; })()`);
});

test('rail: the tasks not finished are listed first, under Active, then the finished ones by group, each half folded until opened; and the filter finds a task by its group', async () => {
  const story = { id: 's1', type: 'story', label: 'Tower', jira: 'CP-1559' };
  const waits = { ...card('t-a', 'Alpha', true), status: { key: 'checkpoint', label: 'Plan approval', tone: 'you', group: 'attention', resumable: false } };
  const tasks = [{ ...waits, group: story }, card('t-b', 'Beta', true), { ...card('t-c', 'Gamma', false), group: story }];
  const sections = [
    { key: 'active', kind: 'active', label: 'Active', taskIds: ['t-a', 't-b'] },
    { key: 'story:s1', kind: 'story', label: 'Tower', jira: 'CP-1559', taskIds: ['t-c'] },
  ];
  const listed = () => b.eval(`[...document.querySelectorAll('.tree-sections .tree-sec .ts-name, .tree-sections .tree-task')].map((e) => e.dataset.id ?? e.textContent)`);
  const filter = (text) => b.eval(`(() => { const el = document.querySelector('.tree-filter'); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify(tasks)}, sections: ${JSON.stringify(sections)} }; window.CS.S.ui.taskTabs = []; window.CS.S.ui.treeOpen = {}; await window.CS.loadOverview(); await window.CS.go({ name: 'home' }); return true; })()`);
  assert.deepEqual(await listed(), ['Active', 'Finished'], 'both folded until you open them');
  const half = (key) => `document.querySelector('.tree-half[data-key="${key}"]')`;
  assert.equal(await b.eval(`${half('active')}.querySelector('.nb.you')?.textContent`), '1', 'folded, it still says how many wait for you');
  await b.eval(`${half('active')}.click(); ${half('finished')}.click(); true`);
  assert.deepEqual(await listed(), ['Active', 't-a', 't-b', 'Finished', 'Story CP-1559']);

  assert.match(await b.eval(`document.querySelector('.tree-task[data-id="t-a"]').title`), /\nStory CP-1559 · Tower\n/, 'which group an active task belongs to, on hover');

  assert.equal(await b.eval(`!!document.querySelector('.tree-filter')`), false, 'the field is behind its button');
  await b.eval(`document.querySelector('.rail [data-action="tree-search"]').click(); true`);
  await until(`document.activeElement?.id === 'tree-filter'`, 'the field, ready to type in');
  await filter('cp-1559');
  await until(`!!document.querySelector('.tree-task[data-id="t-c"]')`, 'the story opened by the filter');
  assert.deepEqual(await listed(), ['Active', 't-a', 'Finished', 'Story CP-1559', 't-c'], "the story's task still going is found too");
  await b.eval(`document.querySelector('.rail [data-action="tree-search"]').click(); true`);
  await until(`!document.querySelector('.tree-filter') && !document.querySelector('.tree-task[data-id="t-c"]')`, 'the field closed, the story folded again');

  if (process.env.RAIL_SHOT) {
    const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(process.env.RAIL_SHOT, Buffer.from(data, 'base64'));
  }
  await b.eval(`(async () => { window.__overview = {}; await window.CS.loadOverview(); return true; })()`);
});

test('all tasks: every task in one list, by group or by status; narrowed by a word; a task opens from it or does what its menu says', async () => {
  const epic = { id: 'e1', type: 'epic', label: 'Checkout', jira: 'SHOP-100' };
  const waits = { ...card('t-a', 'Guest checkout', true), group: epic, status: { key: 'waiting', label: 'Approve the plan', tone: 'you', group: 'attention', resumable: false }, checkpoint: { id: 'approve-plan', title: 'Plan', hint: '' } };
  const merged = { ...card('t-c', 'Shipping cost', false), group: epic, prs: { api: 'https://github.com/acme/api/pull/398' }, cost: 2.04 };
  const tasks = [waits, card('t-b', 'Apple Pay', true), merged];
  const sections = [
    { key: 'active', kind: 'active', label: 'Active', taskIds: ['t-a', 't-b'] },
    { key: 'epic:e1', kind: 'epic', label: 'Checkout', jira: 'SHOP-100', taskIds: ['t-c'] },
  ];
  await b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify(tasks)}, sections: ${JSON.stringify(sections)} }; window.CS.S.ui.taskTabs = []; await window.CS.loadOverview(); await window.CS.go({ name: 'home' }); return true; })()`);
  await b.eval(`document.querySelector('.nav-item[data-name="tasks"]').click(); true`);
  await until(`document.querySelectorAll('.tl-row').length === 3`, 'the rows');
  const heads = () => b.eval(`[...document.querySelectorAll('.tl-head')].map((e) => e.innerText.replace(/\\s+/g, ' ').trim())`);
  const rows = () => b.eval(`[...document.querySelectorAll('.tl-open')].map((e) => e.dataset.id)`);
  assert.deepEqual(await heads(), ['Active 2', 'Checkout SHOP-100 1']);
  assert.match(await textOf(`document.querySelector('.tl-open[data-id="t-a"]')`), /Guest checkout Checkout · plan waits for you/);
  assert.match(await textOf(`document.querySelector('.tl-open[data-id="t-c"]')`), /Shipping cost api #398 .*\$2\.04/);
  assert.deepEqual(await b.eval(`[...document.querySelectorAll('.tl-filter button')].map((e) => [...e.childNodes].map((n) => n.textContent).join(' '))`), ['Everything 3', 'Your turn 1', 'Working 1', 'Paused 0', 'Finished 1']);

  await b.eval(`document.querySelector('.tl-head[data-key="epic:e1"]').click(); true`);
  assert.deepEqual(await rows(), ['t-a', 't-b'], 'folded');
  const find = (text) => b.eval(`(() => { const el = document.querySelector('.tl-find input'); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await find('shop-100');
  assert.deepEqual(await rows(), ['t-a', 't-c'], 'by its group, a folded one too');
  await find('');
  await b.eval(`document.querySelector('.tl-head[data-key="epic:e1"]').click(); document.querySelector('[data-action="show-tasks"][data-id="done"]').click(); true`);
  assert.deepEqual(await rows(), ['t-c']);
  await b.eval(`document.querySelector('[data-action="show-tasks"][data-id="all"]').click(); (() => { const el = document.querySelector('[data-change="tasks-by"]'); el.value = 'status'; el.dispatchEvent(new Event('change', { bubbles: true })); })(); true`);
  assert.deepEqual(await heads(), ['Your turn 1', 'Working 1', 'Finished 1']);
  await b.eval(`(() => { const el = document.querySelector('[data-change="tasks-by"]'); el.value = 'group'; el.dispatchEvent(new Event('change', { bubbles: true })); })(); true`);

  await b.eval(`document.querySelector('.tl-row:has([data-id="t-b"]) [data-action="eff-menu"]').click(); true`);
  assert.deepEqual(await b.eval(`[...document.querySelectorAll('.tl-row .menu-wrap.open .menu button')].map((e) => e.textContent.trim())`), ['Open task', 'Open in a tab', 'Stop task', 'Delete task']);
  await b.eval(`document.querySelector('.tl-row .menu-wrap.open [data-action="open-in-tab"]').click(); true`);
  await until(`document.querySelectorAll('.task-tabs .task-tab[data-id="t-b"]').length === 1`, 'the tab');

  // What waits and what is new, under the bell.
  await b.eval(`(async () => { window.__overview.tasks[2].unseen = true; await window.CS.loadOverview(); return true; })()`);
  assert.equal(await b.eval(`document.querySelector('.bar-news .icon-btn').title`), '1 task need you, 1 task finished');
  assert.deepEqual(await b.eval(`[...document.querySelectorAll('.bar-news .menu button b')].map((e) => e.textContent)`), ['Guest checkout', 'Shipping cost']);
  await b.eval(`(async () => { window.__overview = {}; window.CS.S.ui.taskTabs = []; await window.CS.loadOverview(); await window.CS.go({ name: 'home' }); return true; })()`);
});

test('search: `/` or its button opens it over any screen; the arrows and Enter go to a task, a section or a new task of the words', async () => {
  const tasks = [card('t-a', 'Guest checkout', true), card('t-b', 'Promo codes at checkout', false)];
  await b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify(tasks)}, sections: [] }; await window.CS.loadOverview(); await window.CS.go({ name: 'agents' }); document.activeElement?.blur(); return true; })()`);
  const key = async (k, code = k, text) => {
    await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, ...(text && { text }) });
    await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code });
  };
  const rows = () => b.eval(`[...document.querySelectorAll('.sr-row')].map((e) => e.querySelector('.sr-text').textContent)`);
  const type = (text) => b.eval(`(() => { const el = document.querySelector('.search-box input'); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await key('/', 'Slash', '/');
  await until(`document.activeElement?.matches('.search-box input')`, 'the search');
  assert.equal(await b.eval(`document.activeElement.value`), '', 'the slash itself is not typed');
  assert.equal((await rows())[0], 'Guest checkout', 'before any words: what is going on');
  await type('check');
  const found = await rows();
  assert.deepEqual(found.slice(0, 3), ['Guest checkout', 'Promo codes at checkout', 'Start a task: “check”']);
  assert.ok(found.includes('Repos & checks'), found.join());
  assert.deepEqual(await b.eval(`[...document.querySelectorAll('.sr-group')].map((e) => e.textContent)`), ['Tasks', 'Do']);
  await key('ArrowUp');
  assert.equal(await b.eval(`document.querySelector('.sr-row[aria-selected="true"] .sr-text').textContent`), found.at(-1), 'round to the last');
  await type('repos & ch');
  await key('ArrowDown');
  await key('Enter');
  await until(`!document.querySelector('.search-box') && window.CS.S.route.name === 'repos'`, 'gone there');

  await b.eval(`document.querySelector('.shell [data-action="leave-setup"]').click(); true`);
  await until(`!!document.querySelector('.rail-search')?.checkVisibility()`, 'the rail');
  await b.eval(`document.querySelector('.rail-search').click(); true`);
  await type('fix the "times" <b>');
  await b.eval(`document.querySelector('.sr-row').click(); true`);
  await until(`document.querySelector('#composer-text')?.value === 'fix the "times" <b>'`, 'the words in the composer');
  await key('/', 'Slash', '/');
  assert.equal(await b.eval(`!!document.querySelector('.search-box')`), false, 'typed in a field, it is a slash');
  await b.eval(`(async () => { window.__overview = {}; window.CS.S.draft.text = ''; await window.CS.loadOverview(); await window.CS.go({ name: 'home', compose: '' }); return true; })()`);
});

test('tabs: Setup keeps a tab at the section you were on, until it is closed', async () => {
  await b.eval(`(async () => { window.CS.S.ui.screenTabs = undefined; await window.CS.go({ name: 'home' }); return true; })()`);
  const tab = `document.querySelector('.screen-tab')`;
  assert.equal(await b.eval(`!!${tab}`), false);
  await b.eval(`(async () => { await window.CS.go({ name: 'repos' }); await window.CS.go({ name: 'mcp' }); await window.CS.go({ name: 'home' }); return true; })()`);
  assert.equal(await textOf(tab), 'Setup');
  await b.eval(`${tab}.querySelector('.tab-open').click(); true`);
  await until(`window.CS.S.route.name === 'mcp' && ${tab}.classList.contains('active')`, 'where it was');
  await b.eval(`${tab}.querySelector('.tab-x').click(); true`);
  await until(`window.CS.S.route.name === 'home' && !${tab}`, 'closed');
});

test('rail: its edge is dragged to a width, which stays after a reload; a double-click brings its own back', async () => {
  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); return true; })()`);
  const width = () => b.eval(`Math.round(document.querySelector('#rail').getBoundingClientRect().width)`);
  const own = await width();
  const mouse = (type, x, more = {}) => b.send('Input.dispatchMouseEvent', { type, x, y: 400, button: 'left', clickCount: 1, ...more });
  const drag = async (by) => {
    const x = (await width()) - 3;
    await mouse('mousePressed', x);
    await mouse('mouseMoved', x + by / 2, { buttons: 1 });
    await mouse('mouseMoved', x + by, { buttons: 1 });
    await mouse('mouseReleased', x + by);
    await b.sleep(100);
  };
  await drag(100);
  assert.equal(await width(), own + 100);
  assert.equal(await b.eval(`Math.round(document.querySelector('.workarea').getBoundingClientRect().left)`), own + 100, 'the page gives way');
  await drag(-400);
  assert.equal(await width(), 200, 'no narrower than its names need');
  await drag(60);
  await b.goto(URL_);
  await b.eval(HEALTH);
  await until('!!(window.CS && window.CS.S.overview)', 'the page again');
  await setHealth({});
  assert.equal(await width(), 260);
  const x = (await width()) - 3;
  for (const clickCount of [1, 2]) {
    await mouse('mousePressed', x, { clickCount });
    await mouse('mouseReleased', x, { clickCount });
  }
  await b.sleep(100);
  assert.equal(await width(), own);
});

test("settings: the page's colours are picked under Look and change at once, for the rail and the page", async () => {
  const ground = () => b.eval(`[document.documentElement.dataset.colors, getComputedStyle(document.querySelector('#rail')).backgroundColor]`);
  await b.eval(`(async () => { await window.CS.go({ name: 'settings' }); return true; })()`);
  await until(`!!document.querySelector('[data-key="colors"]')`, 'the setting');
  const pick = (v) => b.eval(`(() => { const el = document.querySelector('[data-key="colors"]'); el.value = '${v}'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const before = await ground();
  assert.equal(before[0], 'plum');
  await pick('slate');
  await until(`document.documentElement.dataset.colors === 'slate'`, 'slate');
  assert.notEqual((await ground())[1], before[1]);
  await pick('midnight');
  await until(`document.documentElement.dataset.colors === 'midnight' && document.documentElement.dataset.buttons === '#57ff97'`, 'midnight, with its green buttons');
  await pick('plum');
  await until(`document.documentElement.dataset.colors === 'plum' && !document.documentElement.dataset.buttons`, 'the default again');
  assert.deepEqual(await ground(), before);
  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); return true; })()`);
});

test("settings: dark or light is yours to pick over the editor's; high contrast and the editor's own colours stay its", async () => {
  await b.eval(`(async () => { await window.CS.go({ name: 'settings' }); return true; })()`);
  const shown = () => b.eval(`[...document.body.classList].filter((c) => c.startsWith('vscode-')).join(' ')`);
  const pick = async (v) => {
    await until(`!!document.querySelector('[data-action="pick-theme"][data-value="${v}"]')`, 'the pictures');
    await b.eval(`document.querySelector('[data-action="pick-theme"][data-value="${v}"]').click(); true`);
    await until(`document.querySelector('[data-action="pick-theme"][data-value="${v}"]')?.getAttribute('aria-checked') === 'true'`, v);
  };
  /** The host puts its own theme on, as VS Code does. */
  const host = (cls, kind = cls) => b.eval(`(() => { document.body.dataset.vscodeThemeKind = '${kind}'; document.body.className = '${cls}'; return true; })()`);
  await host('vscode-dark');
  await pick('light');
  assert.equal(await shown(), 'vscode-light');
  await host('vscode-dark');
  await until(`document.body.classList.contains('vscode-light')`, "light again after the editor's theme changed");
  await host('vscode-high-contrast');
  await b.sleep(50);
  assert.equal(await shown(), 'vscode-high-contrast');
  await host('vscode-dark');
  await until(`document.body.classList.contains('vscode-light')`, 'back');

  const colors = (v) => b.eval(`(() => { const el = document.querySelector('[data-key="colors"]'); el.value = '${v}'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await colors('editor');
  await until(`document.body.classList.contains('vscode-dark') && document.querySelector('[data-value="light"][data-action="pick-theme"]').disabled`, "the editor's own");
  await colors('plum');
  await until(`document.body.classList.contains('vscode-light')`, 'yours');

  await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await pick('system');
  assert.equal(await shown(), 'vscode-dark');
  await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await until(`document.body.classList.contains('vscode-light')`, 'as the system goes');
  await b.send('Emulation.setEmulatedMedia', { features: [] });
  await pick('auto');
  await until(`document.body.classList.contains('vscode-dark')`, "the editor's");
  await b.eval(`(async () => { delete document.body.dataset.vscodeThemeKind; await window.CS.go({ name: 'home' }); return true; })()`);
});

test('settings: the list on the left goes to a section and marks the one you are in; how a task works is a press', async () => {
  await b.eval(`(async () => { await window.CS.go({ name: 'settings' }); return true; })()`);
  const now = `document.querySelector('.st-nav [aria-current="true"]')?.textContent`;
  await until(`${now} === 'Look'`, 'the first');
  assert.deepEqual(await b.eval(`[...document.querySelectorAll('.st-nav button')].map((e) => e.textContent)`), ['Look', 'How agents work', 'Safety', 'Workspace', 'Claude Code', 'Notifications', 'Config files']);
  await b.eval(`document.querySelector('.st-nav [data-sec="safety"]').click(); true`);
  await until(`${now} === 'Safety'`, 'the one gone to');
  const mode = (v) => `document.querySelector('[data-action="set-git"][data-value="${v}"]')`;
  const was = await b.eval(`${mode('worktree')}.getAttribute('aria-pressed') === 'true' ? 'worktree' : 'branch'`);
  const other = was === 'worktree' ? 'branch' : 'worktree';
  for (const v of [other, was]) {
    await b.eval(`${mode(v)}.click(); true`);
    await until(`${mode(v)}?.getAttribute('aria-pressed') === 'true'`, v);
  }
  await b.eval(`(() => { const el = document.querySelector('[data-path="limits.reviewRounds"]'); el.value = '__other'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await until(`document.activeElement?.matches('input[type="number"][data-path="limits.reviewRounds"]')`, 'a number to type');
  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); return true; })()`);
});

test('tabs: the bar over the page stays at the top as the page scrolls, over what goes by', async () => {
  await b.eval(`(async () => { await window.CS.go({ name: 'settings' }); return true; })()`);
  await until(`!!document.querySelector('#sec-config')`, 'a long page');
  const seen = `(() => { const r = document.querySelector('.tabs-bar').getBoundingClientRect(); return [Math.round(scrollY) > 0, Math.round(r.top), !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.tabs-bar')]; })()`;
  assert.deepEqual(await b.eval(seen), [false, 0, true]);
  await b.eval(`window.scrollTo(0, 600); true`);
  assert.deepEqual(await b.eval(seen), [true, 0, true]);
  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); return true; })()`);
});

test('settings: the page takes a colour of your own: picked, it is drawn in its shades; another palette leaves it', async () => {
  const ground = () => b.eval(`getComputedStyle(document.querySelector('#rail')).backgroundColor`);
  await b.eval(`(async () => { await window.CS.go({ name: 'settings' }); return true; })()`);
  await until(`!!document.querySelector('select[data-key="colors"]')`, 'the setting');
  const plum = await ground();
  const set = (sel, value, type) => b.eval(`(() => { const el = document.querySelector('${sel}'); el.value = '${value}'; el.dispatchEvent(new Event('${type}', { bubbles: true })); return true; })()`);
  await set('select[data-key="colors"]', 'custom', 'change');
  await until(`document.querySelector('.input[data-key="themeColor"]')?.value === '73, 98, 156'`, 'the default');
  const own = await ground();
  await set('[type=color][data-key="themeColor"]', '#ff0000', 'input');
  const red = await ground();
  assert.match(red, /^rgb\((\d+), (\d+), \2\)$/, 'shown while the picker is open');
  await set('.input[data-key="themeColor"]', '0, 160, 60', 'change');
  await until(`document.querySelector('.input[data-key="themeColor"]')?.value === '0, 160, 60' && getComputedStyle(document.querySelector('#rail')).backgroundColor !== '${red}'`, 'saved');
  const [r, g, bl] = (await ground()).match(/\d+/g).map(Number);
  assert.ok(g > r && g > bl, 'shades of green');
  await set('select[data-key="colors"]', 'graphite', 'change');
  await until(`document.documentElement.dataset.colors === 'graphite' && !document.querySelector('[data-key="themeColor"]')`, 'another palette, the picker away');
  await set('select[data-key="colors"]', 'custom', 'change');
  await until(`!!document.querySelector('[data-action="reset-color"][data-key="themeColor"]')`, 'your own again');
  await b.eval(`document.querySelector('[data-action="reset-color"][data-key="themeColor"]').click(); true`);
  await until(`document.querySelector('.input[data-key="themeColor"]')?.value === '73, 98, 156'`, 'reset');
  assert.equal(await ground(), own);
  await set('select[data-key="colors"]', 'plum', 'change');
  await until(`document.documentElement.dataset.colors === 'plum'`, 'the default again');
  assert.equal(await ground(), plum);
  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); return true; })()`);
});

test('settings: the buttons take a colour of your own, picked or typed as RGB, with text that reads on it, until reset', async () => {
  await b.eval(`(async () => { await window.CS.go({ name: 'settings' }); return true; })()`);
  await until(`!!document.querySelector('.colour-row')`, 'the setting');
  const look = (sel) => b.eval(`(() => { const c = getComputedStyle(document.querySelector('.button-sample ${sel}')); return [c.backgroundColor, c.color]; })()`);
  const own = [await look('.primary'), await look('.you')];
  const set = (sel, value, type) => b.eval(`(() => { const el = document.querySelector('.colour-row:has([data-key="buttonColor"]) ${sel}'); el.value = '${value}'; el.dispatchEvent(new Event('${type}', { bubbles: true })); return true; })()`);

  await set('[type=color]', '#ffe000', 'input');
  await b.sleep(300); // the button's own transition
  assert.deepEqual(await look('.primary'), ['rgb(255, 224, 0)', 'rgb(0, 0, 0)'], 'shown while the picker is open');
  await set('.input', '20, 60, 160', 'change');
  await until(`document.querySelector('.colour-row:has([data-key="buttonColor"]) .input')?.value === '20, 60, 160' && !!document.querySelector('[data-action="reset-color"]')`, 'saved');
  await b.sleep(300);
  for (const sel of ['.primary', '.you']) assert.deepEqual(await look(sel), ['rgb(20, 60, 160)', 'rgb(255, 255, 255)'], sel);
  await set('.input', 'blue-ish', 'change');
  assert.equal(await b.eval(`document.documentElement.dataset.buttons`), '#143ca0', 'what is no colour changes nothing');

  await b.eval(`document.querySelector('[data-action="reset-color"]').click(); true`);
  await until(`!document.documentElement.dataset.buttons && !document.querySelector('[data-action="reset-color"]')`, "reset: the palette's");
  await b.sleep(300);
  assert.deepEqual([await look('.primary'), await look('.you')], own);
  await set('.input', '20, 60, 160', 'change');
  await until(`document.documentElement.dataset.buttons === '#143ca0'`, 'yours again');
  await set('.input', '', 'change');
  await until(`!document.documentElement.dataset.buttons`, "emptied: the palette's too");
  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); return true; })()`);
});

/** Draws the page in a look, with the overview saying the same, and nothing on its way to another colour. */
const wear = (look, theme = 'vscode-dark') => b.eval(`(async () => {
  if (!window.__still) { window.__still = new CSSStyleSheet(); window.__still.replaceSync('*, *::before, *::after { transition: none !important; animation: none !important; }'); }
  document.adoptedStyleSheets = [window.__still];
  Object.assign(window.__overview, ${JSON.stringify(look)});
  document.body.classList.remove('vscode-dark', 'vscode-light', 'vscode-high-contrast', 'cs-phone');
  document.body.classList.add(...${JSON.stringify(theme.split(' '))});
  await window.CS.loadOverview();
  return true;
})()`);
/** The page as it was before `wear`. */
const undress = () => b.eval(`(async () => {
  for (const k of ['colors', 'themeColor', 'buttonColor']) delete window.__overview[k];
  document.adoptedStyleSheets = [];
  document.body.classList.remove('vscode-light', 'vscode-high-contrast', 'cs-phone');
  document.body.classList.add('vscode-dark');
  await window.CS.loadOverview();
  return true;
})()`);

/** The controls on screen whose text reads worse than 4.5:1 on what is drawn under it, as the browser mixes it. */
const FAINT = `(() => {
  const at = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  const paint = (colours) => { at.clearRect(0, 0, 1, 1); for (const c of colours) { at.fillStyle = c; at.fillRect(0, 0, 1, 1); } return [...at.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const light = (rgb) => { const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const seen = [], faint = [];
  for (const el of document.querySelectorAll('.btn, .nav-item, .tree-sec, .tree-task, .tab, .chip, .nb, .badge')) {
    if (el.disabled || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || !el.textContent.trim()) continue;
    const under = [];
    for (let e = el; e; e = e.parentElement) under.unshift(getComputedStyle(e).backgroundColor);
    const ground = paint(under), text = paint([...under, getComputedStyle(el).color]);
    const [hi, lo] = [light(ground), light(text)].sort((x, y) => y - x);
    seen.push(el);
    if ((hi + 0.05) / (lo + 0.05) < 4.5) faint.push(el.className + ' "' + el.textContent.trim().slice(0, 24) + '" ' + ((hi + 0.05) / (lo + 0.05)).toFixed(2));
  }
  return { seen: seen.length, faint: [...new Set(faint)] };
})()`;

test('colours: every button, tab, chip and item of the rail reads on what is under it, in each palette, dark and light', async () => {
  const taskId = await b.eval(`(async () => (await window.CS.call('start', { text: 'Read me in every colour' })).taskId)()`);
  const looks = [
    { colors: 'plum', buttonColor: '' },
    { colors: 'midnight', buttonColor: '' },
    { colors: 'custom', themeColor: '#ffe000', buttonColor: '#808080' },
    { colors: 'graphite', buttonColor: '' },
    { colors: 'slate', buttonColor: '#143ca0' },
    { colors: 'warm', buttonColor: '#ff0000' },
  ];
  const faint = [];
  try {
    await b.eval(`(async () => { window.CS.S.ui.treeOpen = { active: true, finished: true }; await window.CS.loadOverview(); return true; })()`);
    await until(`(window.CS.loadOverview(), window.CS.S.overview.tasks.some((t) => t.taskId === ${JSON.stringify(taskId)} && t.status.group === 'attention'))`, 'the task to ask');
    for (const route of [{ name: 'home' }, { name: 'task', taskId }, { name: 'settings' }]) {
      await b.eval(`(async () => { await window.CS.go(${JSON.stringify(route)}); return true; })()`);
      if (route.name === 'task') await until(`!!document.querySelector('.cp-foot .btn.you')`, 'the question');
      if (route.name === 'settings') await until(`!!document.querySelector('.button-sample .btn')`, 'Settings');
      for (const look of looks) for (const theme of ['vscode-dark', 'vscode-light']) {
        await wear(look, theme);
        const r = await b.eval(FAINT);
        assert.ok(r.seen >= 5, `${route.name}: something to read`);
        for (const f of r.faint) faint.push(`${route.name}, ${look.colors} ${look.themeColor ?? ''} ${look.buttonColor}, ${theme}: ${f}`);
      }
    }
    assert.deepEqual(faint, []);
  } finally {
    await undress();
    await b.eval(`(async () => { await window.CS.call('stop', { taskId: ${JSON.stringify(taskId)} }).catch(() => undefined); window.CS.S.ui.treeOpen = {}; window.CS.S.ui.taskTabs = []; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test("colours: high contrast keeps its own, whatever is picked; the phone has the computer's; the editor's palette is the editor's", async () => {
  const drawn = () => b.eval(`[document.querySelector('#rail'), document.querySelector('.rail-new')].map((e) => getComputedStyle(e).backgroundColor)`);
  const plain = { colors: 'graphite', buttonColor: '' }, mine = { colors: 'custom', themeColor: '#ff0000', buttonColor: '#00ff00' };
  try {
    const both = [];
    for (const theme of ['vscode-dark vscode-high-contrast', 'vscode-dark cs-phone', 'vscode-dark']) {
      await wear(plain, theme);
      const own = await drawn();
      await wear(mine, theme);
      both.push([own, await drawn()]);
    }
    const [contrast, phone, computer] = both;
    assert.deepEqual(contrast[1], contrast[0], 'high contrast');
    assert.deepEqual(phone, computer, 'the phone');
    assert.notDeepEqual(phone[1], phone[0]);
    await wear({ colors: 'editor', buttonColor: '' });
    const theirs = await b.eval(`(() => { const css = getComputedStyle(document.body); return ['--vscode-sideBar-background', '--vscode-button-background'].map((v) => { const i = document.createElement('i'); i.style.color = css.getPropertyValue(v); document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; }); })()`);
    assert.deepEqual(await drawn(), theirs);
  } finally {
    await undress();
  }
});

test('colours: a page loaded again is drawn as it was before the host has said anything', async () => {
  await b.eval(`(async () => { await window.CS.call('updateSetting', { key: 'colors', value: 'warm' }); await window.CS.call('updateSetting', { key: 'buttonColor', value: '#143ca0' }); return true; })()`);
  // Changed by the host, not on the Settings page: Home hears of it.
  await until(`document.documentElement.dataset.colors === 'warm' && document.documentElement.dataset.buttons === '#143ca0'`, 'the change to come by itself');
  // What the shell looks like as it is first drawn, kept by the first element of it.
  const { identifier } = await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `new MutationObserver((_, o) => { if (!document.querySelector('.shell')) return; o.disconnect(); window.__first = [document.documentElement.dataset.colors, document.documentElement.dataset.buttons, !!window.CS?.S.overview]; }).observe(document, { childList: true, subtree: true });` });
  await b.goto(URL_);
  await b.eval(HEALTH);
  await until('!!(window.CS && window.CS.S.overview)', 'the page again');
  await b.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  assert.deepEqual(await b.eval('window.__first'), ['warm', '#143ca0', false]);
  await setHealth({});
  await b.eval(`(async () => { await window.CS.call('updateSetting', { key: 'colors', value: 'plum' }); await window.CS.call('updateSetting', { key: 'buttonColor', value: '' }); return true; })()`);
  await until(`document.documentElement.dataset.colors === 'plum' && !document.documentElement.dataset.buttons`, 'the defaults again');
});

test("plugins in the rail: one item each, open with its pages under it and in its header; a page's frame gets the colours, plain, and again as they change", async () => {
  // A plugin's page, as far as the dashboard sees one: it says it is ready and gives back what it is told.
  const plugin = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<script>addEventListener('message', (e) => parent.postMessage({ echo: e.data }, '*')); parent.postMessage({ type: 'claudestrator:ready' }, '*');</script>`));
  await new Promise((r) => plugin.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${plugin.address().port}/`;
  const menus = [{ plugin: 'cchand', scope: 'user', file: '/p/cchand/library.yaml', title: 'Cloud', icon: 'cloud', pages: [{ page: 'sessions', title: 'Sessions' }, { page: 'servers', title: 'Servers' }] }];
  const item = `document.querySelector('.nav-menu[data-plugin="cchand"]')`;
  const pages = () => b.eval(`[...document.querySelectorAll('.nav-sub')].filter((e) => e.checkVisibility()).map((e) => [e.innerText.trim(), e.classList.contains('active')])`);
  const last = () => b.eval('window.__told.at(-1)');
  await b.eval(`(async () => {
    window.__told = [];
    window.__echo = (e) => { if (e.data && e.data.echo) window.__told.push(e.data.echo); };
    window.addEventListener('message', window.__echo);
    window.__fetch = window.fetch;
    window.fetch = (url, o) => {
      const m = o && o.body ? JSON.parse(o.body) : {};
      if (m.method !== 'pluginPage') return window.__fetch.call(window, url, o);
      setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'res', id: m.id, ok: true, data: { url: ${JSON.stringify(url)} } } })));
      return Promise.resolve();
    };
    window.__overview.pluginMenus = ${JSON.stringify(menus)};
    window.__overview.pluginNews = { '/p/cchand/library.yaml': { title: 'A session asks', count: 1, tone: 'you', items: [{ page: 'servers', id: 's1', title: 'Which currency?', action: 'Answer' }] } };
    await window.CS.go({ name: 'home' });
    await window.CS.loadOverview();
    return true;
  })()`);
  try {
    assert.deepEqual(await pages(), [], 'only the item until it is open');
    assert.equal(await textOf(`${item}.querySelector('.nb')`), '1');
    // What it has for you is on Home too, beside the tasks; its button opens the app at that.
    assert.match(await textOf(`document.querySelector('.home-apps')`), /From your apps.*A session asks.*Which currency\?.*Answer/);
    await b.eval(`[...document.querySelectorAll('.home-apps button')].find((e) => e.checkVisibility() && e.textContent === 'Answer').click(); true`);
    await until(`!!document.querySelector('.plugin-frame')`, 'the page of the app');
    assert.deepEqual(await b.eval(`window.CS.S.route.page`), 'servers');
    await b.eval(`window.CS.go({ name: 'home' }).then(() => true)`);
    await b.eval(`${item}.click(); true`);
    await until(`!!document.querySelector('.app-head')`, 'the app');
    assert.deepEqual(await pages(), [['Sessions', false], ['Servers', true]], 'at the page you were on');
    await b.eval(`[...document.querySelectorAll('.app-pages .tab')].find((e) => e.textContent.trim() === 'Sessions').click(); true`);
    await until(`window.CS.S.route.page === 'sessions'`, 'the tab in its header');
    await b.eval(`[...document.querySelectorAll('.nav-sub')].at(-1).click(); true`);
    await until(`window.__told.length > 0`, 'the frame to be told');
    assert.deepEqual(await pages(), [['Sessions', false], ['Servers', true]]);
    const first = await last();
    assert.deepEqual([first.type, first.kind], ['claudestrator:theme', 'dark']);
    // The form every plugin takes a colour in: a hex or rgb(a). Anything else it leaves out.
    const COLOUR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%/+-]+\))$/i;
    for (const [name, value] of Object.entries(first.tokens)) assert.match(value, COLOUR, name);
    assert.deepEqual([first.tokens['accent-default'], first.tokens['text-on-accent']], ['#f2eff6', '#1b1920'], "the palette's button, with what reads on it");

    const told = await b.eval('window.__told.length');
    await wear({ colors: 'slate', buttonColor: '#143ca0' });
    await until(`window.__told.length > ${told} && window.__told.at(-1).tokens['accent-default'] === '#143ca0'`, 'the frame to hear of the new colours');
    const next = await last();
    assert.equal(next.tokens['text-on-accent'], '#ffffff');
    assert.notEqual(next.tokens['bg-app'], first.tokens['bg-app']);
    await wear({ colors: 'slate', buttonColor: '#143ca0' }, 'vscode-light');
    await until(`window.__told.at(-1).kind === 'light'`, 'the light theme');
  } finally {
    await undress();
    await b.eval(`(async () => { window.fetch = window.__fetch; window.removeEventListener('message', window.__echo); delete window.__overview.pluginMenus; delete window.__overview.pluginNews; await window.CS.go({ name: 'home' }); await window.CS.loadOverview(); return true; })()`);
    plugin.closeAllConnections();
    plugin.close();
  }
});

test('rail: its edge moves with the arrow keys too, leaves the page its room, and is not there on a folded or a narrow one', async () => {
  const width = () => b.eval(`Math.round(document.querySelector('#rail').getBoundingClientRect().width)`);
  const shown = () => b.eval(`document.querySelector('.rail-grip').checkVisibility()`);
  const press = async (key, times = 1) => {
    for (let i = 0; i < times; i++) for (const type of ['keyDown', 'keyUp']) await b.send('Input.dispatchKeyEvent', { type, key, code: key });
  };
  // The new size reaches the page a moment after the command returns.
  const size = async (w) => {
    await b.send('Emulation.setDeviceMetricsOverride', { width: w, height: 800, deviceScaleFactor: 1, mobile: false });
    await until(`innerWidth === ${w}`, `a window ${w} px wide`);
    await b.eval('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  };
  try {
    await b.eval(`document.querySelector('.rail-grip').focus(); true`);
    const own = await width();
    const wide = await b.eval('innerWidth');
    await press('ArrowRight', 2);
    assert.equal(await width(), own + 32);
    await press('ArrowLeft');
    assert.equal(await width(), own + 16);
    await press('ArrowUp');
    assert.equal(await width(), own + 16, 'only left and right');
    await press('ArrowRight', 20);
    assert.equal(await width(), 520, 'no wider than this');
    assert.equal(await b.eval('window.CS.S.ui.railWidth'), 520);

    await size(900);
    assert.equal(await width(), 420, 'the page beside it keeps 480 px');
    await size(700);
    assert.equal(await shown(), false, 'a narrow panel opens the rail as a sheet');
    await size(wide);
    assert.equal(await width(), 520, 'and it is as wide as before in a wide one');
    await b.eval(`document.querySelector('.rail-fold').click(); true`);
    assert.equal(await width(), 60);
    assert.equal(await shown(), false);
    await b.eval(`document.querySelector('.rail-fold').click(); true`);
    assert.equal(await width(), 520);
  } finally {
    await b.send('Emulation.clearDeviceMetricsOverride');
    await b.eval(`document.querySelector('.rail-grip').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); document.activeElement.blur(); true`);
  }
});

test('rail: MCP servers in Setup: how many have a problem, else a dot for all connected or not checked yet', async () => {
  const badge = async (mcp) => {
    await b.eval(`(async () => { window.__overview.mcp = ${JSON.stringify({ installed: 0, checking: false, ...mcp })}; await window.CS.loadOverview(); await window.CS.go({ name: 'mcp' }); return true; })()`);
    return b.eval(`(() => { const e = document.querySelector('.nav-item[data-name="mcp"] :is(.nb, .mcp-dot)'); return e && [e.className, e.innerText, e.title]; })()`);
  };
  try {
    assert.deepEqual(await badge({ total: 3, connected: 1, problems: 2 }), ['nb warn', '2', '2 servers with a problem']);
    assert.deepEqual(await badge({ total: 3, connected: 3, problems: 0 }), ['mcp-dot s-connected', '', 'All connected']);
    assert.deepEqual(await badge({ total: 3, connected: 1, problems: 0 }), ['mcp-dot s-installed', '', 'Not checked yet']);
    assert.equal(await badge({ total: 0, connected: 0, problems: 0 }), null);
  } finally {
    await b.eval(`(async () => { delete window.__overview.mcp; await window.CS.go({ name: 'home' }); await window.CS.loadOverview(); return true; })()`);
  }
});

test('rail: Active and Finished stay as you left them after a reload', async () => {
  const open = () => b.eval(`[...document.querySelectorAll('.tree-half')].map((e) => [e.dataset.key, e.getAttribute('aria-expanded')])`);
  await b.eval(`(async () => { window.CS.S.ui.treeOpen = {}; await window.CS.loadOverview(); document.querySelector('.tree-half[data-key="active"]').click(); return true; })()`);
  const before = await open();
  assert.deepEqual(before[0], ['active', 'true']);
  await b.goto(URL_);
  await b.eval(HEALTH);
  await until('!!(window.CS && window.CS.S.overview)', 'the page again');
  await setHealth({});
  assert.deepEqual(await open(), before);
  await b.eval(`document.querySelector('.tree-half[data-key="active"]').click(); true`);
  assert.equal((await open())[0][1], 'false');
});

test('rail: Setup takes the rail with its sections, and its back button returns to the screen it was opened from', async () => {
  const items = () => b.eval(`[...document.querySelectorAll('.rail .nav-item .nav-label')].map((e) => e.textContent)`);
  const visible = (sel) => b.eval(`(() => { const e = document.querySelector('${sel}'); return !!e && e.getClientRects().length > 0; })()`);
  await b.eval(`(async () => { await window.CS.go({ name: 'home' }); return true; })()`);
  const work = await items();
  assert.equal(work[0], 'Home');
  assert.equal(work.at(-1), 'Setup');
  assert.equal(await visible('.rail-back'), false);

  await b.eval(`document.querySelector('[data-action="open-setup"]').click(); true`);
  await until(`document.querySelector('.nav-item.active')?.textContent.trim() === 'Agents'`, 'Setup, on its first section');
  assert.deepEqual(await items(), ['Agents', 'Scenarios', 'Repos & checks', 'Plugins', 'Integrations', 'Phone & machines', 'Settings']);
  assert.equal(await visible('.rail-new'), false, 'New task is for the work');
  assert.equal(await visible('.rail-back'), true);

  await b.eval(`document.querySelector('.nav-item[data-name="settings"]').click(); true`);
  await until(`document.querySelector('.nav-item.active')?.textContent.trim() === 'Settings'`, 'another section');
  await b.eval(`document.querySelector('.rail-back').click(); true`);
  await until(`document.querySelector('.nav-item.active')?.textContent.trim().startsWith('Home')`, 'Home again');
  assert.deepEqual(await items(), work);
});

test('new task: "…" on Home opens every option of the same draft and counts the ones set; who plays, where and what runs with it reach the task', async () => {
  await b.eval(`(async () => { window.CS.S.draft = window.CS.emptyDraft(); window.CS.S.ui.screenTabs = undefined; await window.CS.go({ name: 'home' }); return true; })()`);
  const more = `document.querySelector('.composer [data-name="newtask"]')`;
  await until(`!!${more}`, 'the button');
  assert.equal(await textOf(more), '');
  await b.eval(`(() => { const t = document.querySelector('#composer-text'); t.value = 'Pay with a gift card'; t.dispatchEvent(new Event('input', { bubbles: true })); ${more}.click(); return true; })()`);
  await until(`window.CS.S.route.name === 'newtask' && !!document.querySelector('.nt-agent')`, 'the screen');
  assert.equal(await b.eval(`document.querySelector('#composer-text').value`), 'Pay with a gift card', 'the words came along');
  assert.match(await textOf(`document.querySelector('.screen-tab.active')`), /New task/);
  await until(`/→/.test(document.querySelector('[data-region="detect"]').innerText)`, 'what the words are');

  // An agent's menu stays open from its model to its effort; the switch sits another out.
  const agent = (name) => `document.querySelector('.nt-agent:has([data-agent="${name}"])')`;
  await b.eval(`${agent('developer')}.querySelector('.nt-select').click(); ${agent('developer')}.querySelector('[data-action="set-model"][data-level="haiku"]').click(); true`);
  assert.equal(await b.eval(`${agent('developer')}.querySelector('.menu-wrap').classList.contains('open')`), true);
  await b.eval(`${agent('developer')}.querySelector('[data-action="set-effort"][data-level="low"]').click(); true`);
  assert.match(await b.eval(`${agent('developer')}.querySelector('.nt-select').innerText`), /haiku.*, low/i);
  await b.eval(`document.querySelector('.nt h1').click(); ${agent('tester')}.querySelector('.switch input').click(); true`);
  assert.equal(await b.eval(`${agent('tester')}.classList.contains('off')`), true);

  // Its repos: one out, and the last one stays.
  const repos = await b.eval(`[...document.querySelectorAll('[data-change="draft-repo"]')].map((x) => x.dataset.name)`);
  if (repos.length > 1) {
    await b.eval(`document.querySelector('[data-change="draft-repo"]').click(); true`);
    assert.deepEqual(await b.eval(`window.CS.S.draft.repos`), repos.slice(1));
    for (const name of repos.slice(1)) await b.eval(`document.querySelector('[data-change="draft-repo"][data-name="${name}"]').click(); true`);
    assert.deepEqual(await b.eval(`window.CS.S.draft.repos`), repos.slice(-1), 'a task needs one');
    assert.equal(await b.eval(`document.querySelector('[data-change="draft-repo"][data-name="${repos.at(-1)}"]').checked`), true);
  }
  await b.eval(`document.querySelector('#composer-auto').click(); true`);

  // A pasted picture is a chip that can be taken away; one that is empty is refused.
  await b.eval(`(() => { const d = new DataTransfer(); d.items.add(new File(['png'], 'gift-card.png', { type: 'image/png' })); d.items.add(new File(['x'], 'other.log')); d.items.add(new File([], 'empty.txt')); document.querySelector('#composer-text').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); return true; })()`);
  await until(`document.querySelectorAll('.file-chip').length === 2`, 'the files');
  await b.eval(`document.querySelector('[data-action="detach"][data-i="1"]').click(); true`);
  assert.equal((await textOf(`document.querySelector('.composer-files')`)).trim(), 'gift-card.png');

  await b.eval(`window.CS.go({ name: 'home' }); true`);
  await until(`!!${more}`, 'Home');
  assert.equal(await textOf(more), '3', 'an agent out, a model, no approval of the plan');
  assert.equal((await textOf(`document.querySelector('.composer-files')`)).trim(), 'gift-card.png', 'the same task');

  // Saved as a draft: made with all of it, run by nobody.
  await b.eval(`document.querySelector('.screen-tab .tab-open').click(); true`);
  await until(`!!document.querySelector('[data-action="save-draft"]')`, 'the screen again');
  await b.eval(`document.querySelector('[data-action="save-draft"]').click(); true`);
  await until(`window.CS.S.route.name === 'home' && window.CS.S.overview.tasks.some((t) => t.title === 'Pay with a gift card')`, 'the draft on Home');
  const made = await b.eval(`window.CS.S.overview.tasks.find((t) => t.title === 'Pay with a gift card')`);
  assert.equal(made.status.label, 'Not started');
  assert.deepEqual(await b.eval(`[window.CS.S.draft.text, document.querySelectorAll('.file-chip, .screen-tab').length]`), ['', 0], 'the next one starts empty, its tab is gone');
  const task = await b.eval(`window.CS.call('task', { taskId: '${made.taskId}' })`);
  assert.deepEqual([task.attached, task.model.developer, task.effort.developer, task.auto], [['files/gift-card.png'], 'haiku', 'low', true]);
  await b.eval(`(async () => { await window.CS.call('deleteTask', { taskId: '${made.taskId}' }).catch(() => null); return true; })()`);
});

test("task screen: its way is a row over the page, and a card of what is done, now and next in a narrow panel, with every step behind a button", async () => {
  const taskId = await b.eval(`(async () => (await window.CS.call('start', { text: 'Show the way of a task' })).taskId)()`);
  await b.eval(`(async () => { await window.CS.loadOverview(); await window.CS.go({ name: 'task', taskId: ${JSON.stringify(taskId)} }); return true; })()`);
  try {
    await until(`document.querySelectorAll('.score .score-card').length > 3`, 'the way');
    /** What runs over the window's right edge, by class. */
    const over = () => b.eval(`document.documentElement.scrollWidth <= window.innerWidth ? [] : [...document.querySelectorAll('body *')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > window.innerWidth + 0.5).map((e) => e.tagName + '.' + e.getAttribute('class') + ' ' + Math.round(e.getBoundingClientRect().right))`);
    const tops = await b.eval(`[...document.querySelectorAll('.score .score-head')].map((e) => Math.round(e.getBoundingClientRect().top))`);
    assert.equal(new Set(tops).size, 1, 'one row');
    assert.deepEqual(await over(), [], 'nothing runs over the page');
    await b.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 800, deviceScaleFactor: 1, mobile: false });
    await until(`!!document.querySelector('.way-card .way-row') && !document.querySelector('.score')`, 'the card');
    await b.eval(`document.querySelector('[data-action="toggle-steps"]').click(); true`);
    await until(`!!document.querySelector('.score.tall')`, 'the list');
    assert.deepEqual(await over(), [], 'nothing runs over a narrow panel');
  } finally {
    await b.send('Emulation.clearDeviceMetricsOverride');
    await b.eval(`(async () => { delete window.CS.S.ui.stepsOpen; await window.CS.call('stop', { taskId: ${JSON.stringify(taskId)} }).catch(() => undefined); window.CS.S.ui.taskTabs = []; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('task screen: the button turns its way into a column beside the work, kept over a reload; a narrow panel has its list', async () => {
  const taskId = await b.eval(`(async () => (await window.CS.call('start', { text: 'Turn the way of a task' })).taskId)()`);
  const open = () => b.eval(`(async () => { await window.CS.loadOverview(); await window.CS.go({ name: 'task', taskId: ${JSON.stringify(taskId)} }); return true; })()`);
  const turn = () => b.eval(`document.querySelector('[data-action="turn-way"]').click(); true`);
  /** The way's cards by their left and top edge, and where the way and the work beside or under it are. */
  const laid = () => b.eval(`(() => { const box = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }; const cards = [...document.querySelectorAll('.score .score-head')].map((e) => e.getBoundingClientRect()); return { lefts: new Set(cards.map((r) => Math.round(r.left))).size, tops: new Set(cards.map((r) => Math.round(r.top))).size, n: cards.length, way: box('.task-way'), work: box('.task-work'), over: document.documentElement.scrollWidth > window.innerWidth }; })()`);
  try {
    await open();
    await until(`document.querySelectorAll('.score .score-card').length > 3`, 'the way');
    const across = await laid();
    assert.equal(across.tops, 1);
    assert.ok(across.work.top >= across.way.bottom, 'the work is under it');

    await turn();
    await until(`!!document.querySelector('.way-down .score.tall')`, 'the column');
    const down = await laid();
    assert.deepEqual([down.tops, down.over], [down.n, false], 'each step under the one before');
    assert.ok(down.work.left > down.way.right && down.work.top < down.way.bottom, 'the work is beside it');

    await until(`(window.CS.loadOverview(), window.CS.S.overview.taskWay === 'down')`, 'the choice kept by the host');
    await b.goto(URL_);
    await b.eval(HEALTH);
    await until('!!(window.CS && window.CS.S.overview)', 'the page again');
    await setHealth({});
    await open();
    await until(`!!document.querySelector('.way-down .score.tall')`, 'the column after a reload');

    await b.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 800, deviceScaleFactor: 1, mobile: false });
    await until(`!!document.querySelector('.way-card') && !document.querySelector('.way-down')`, 'the card, with no room for a column');
    await b.send('Emulation.clearDeviceMetricsOverride');
    await until(`!!document.querySelector('.way-down .score.tall')`, 'the column once there is room');
    await turn();
    await until(`!document.querySelector('.way-down') && !!document.querySelector('.score:not(.tall)')`, 'the row again');
  } finally {
    await b.send('Emulation.clearDeviceMetricsOverride');
    await b.eval(`(async () => { await window.CS.call('updateSetting', { key: 'taskWay', value: 'across' }); await window.CS.call('stop', { taskId: ${JSON.stringify(taskId)} }).catch(() => undefined); window.CS.S.ui.taskTabs = []; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('task screen: with the rail folded it takes the whole width, the steps to one edge and the details to the other', async () => {
  const taskId = await b.eval(`(async () => (await window.CS.call('start', { text: 'Fill the page with a task' })).taskId)()`);
  const way = (taskWay) => b.eval(`(async () => { await window.CS.call('updateSetting', { key: 'taskWay', value: '${taskWay}' }); await window.CS.loadOverview(); await window.CS.go({ name: 'home' }); await window.CS.go({ name: 'task', taskId: ${JSON.stringify(taskId)} }); return true; })()`);
  const fold = () => b.eval(`document.querySelector('.rail-fold').click(); true`);
  const size = (width) => b.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
  /** The room left and right of the task in its area, how wide the work is, and whether the details are beside it. */
  const laid = () => b.eval(`(() => { const r = (s) => document.querySelector(s).getBoundingClientRect(); const m = r('main'), p = r('.task-page'), w = r('.task-work'), a = r('.task-aside'); return { left: Math.round(p.left - m.left), right: Math.round(m.right - p.right), work: Math.round(w.width), beside: a.left >= w.right, over: document.documentElement.scrollWidth > window.innerWidth }; })()`);
  try {
    await size(1900);
    for (const to of ['across', 'down']) {
      await way(to);
      await until(`!!document.querySelector('.task-aside .aside-card') && !!document.querySelector('.score${to === 'down' ? '.tall' : ':not(.tall)'}')`, 'the task');
      const open = await laid();
      assert.ok(open.left > 32 && open.left === open.right, `${to}: a page of its width in the middle, the rail open`);
      await fold();
      await b.sleep(300);
      const full = await laid();
      assert.deepEqual([full.left, full.right, full.beside, full.over], [32, 32, true, false], `${to}: from edge to edge`);
      assert.ok(full.work > open.work + 300, `${to}: the work gets the room`);
      await fold();
      await b.sleep(300);
      assert.deepEqual(await laid(), open, `${to}: as before with the rail open again`);
    }
    await size(1400);
    await b.sleep(300);
    assert.equal((await laid()).beside, false, 'no room for three columns by an open rail');
    await fold();
    await b.sleep(300);
    assert.equal((await laid()).beside, true, 'and room by a folded one');
    await fold();
  } finally {
    await b.send('Emulation.clearDeviceMetricsOverride');
    await b.eval(`(async () => { if (document.querySelector('.shell.rail-collapsed')) document.querySelector('.rail-fold').click(); await window.CS.call('updateSetting', { key: 'taskWay', value: 'across' }); await window.CS.call('stop', { taskId: ${JSON.stringify(taskId)} }).catch(() => undefined); window.CS.S.ui.taskTabs = []; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test("composer: the tab of the check a task closes the gaps of closes once that task has started, not before; another task's text leaves it", async () => {
  const startOne = (text) => b.eval(`(async () => { const r = await window.CS.call('start', { text: ${JSON.stringify(text)} }); await window.CS.loadOverview(); return r.taskId; })()`);
  const compose = (closes) => b.eval(`(async () => { await window.CS.go({ name: 'home', scenario: 'deliver', compose: 'Close what the check found', closes: ${JSON.stringify(closes)} }); return true; })()`);
  const type = (text) => b.eval(`(() => { const t = document.querySelector('#composer-text'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const start = async () => {
    await b.eval(`document.querySelector('[data-action="start"]').click(); true`);
    await until(`window.CS.S.route.name === 'task'`, 'the new task on screen');
    return b.eval('window.CS.S.route.taskId');
  };
  const made = [];
  try {
    await b.eval(`window.CS.S.ui.taskTabs = []; true`);
    const check = await startOne('A check of the gaps');
    made.push(check);
    await until(`document.querySelectorAll('.task-tab').length === 1`, 'its tab');
    await compose(check);
    assert.deepEqual(await tabs(), [check], 'only written so far');
    const fix = await start();
    made.push(fix);
    await until(`document.querySelectorAll('.task-tab').length === 1 && document.querySelector('.task-tab').dataset.id === ${JSON.stringify(fix)}`, 'its tab in place of the one of the check');

    await compose(fix);
    await type('');
    await type('Something else altogether');
    const other = await start();
    made.push(other);
    await until(`document.querySelectorAll('.task-tab').length === 2`, 'a tab of its own');
    assert.deepEqual(await tabs(), [fix, other]);
  } finally {
    await b.eval(`(async () => { for (const taskId of ${JSON.stringify(made)}) await window.CS.call('stop', { taskId }).catch(() => undefined); window.CS.S.ui.taskTabs = []; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('integrations: a hidden MCP server leaves the list for a folded one, and Show brings it back', async () => {
  const server = (name, state) => ({ name, scope: 'user', state, transport: 'http', target: `https://${name}.example/mcp`, canLogin: true, login: null });
  const servers = [server('asana', 'needs_auth'), server('jenkins', 'failed'), server('atlassian', 'connected')];
  // The harness has no MCP servers of its own: the page is told of these, and what you hid comes from the host.
  await b.eval(`(() => {
    window.addEventListener('message', (e) => { const d = e.data && e.data.data; if (e.data && e.data.type === 'res' && d && Array.isArray(d.servers) && 'hidden' in d) d.servers = ${JSON.stringify(servers)}; }, true);
    window.CS.S.ui.mcpHiddenOpen = false;
    window.CS.go({ name: 'mcp' });
    return true;
  })()`);
  const shown = () => b.eval(`[...document.querySelectorAll('.mcp-list:not(.mcp-hidden) .mcp-name')].map((n) => n.textContent)`);
  await until(`document.querySelectorAll('.mcp-row').length === 3`, 'the servers');
  assert.match(await textOf(`document.querySelector('.in-warning')`), /^asana needs you to sign in\. jenkins does not answer\. Until then agents work without them\. Sign in$/);
  const details = (name) => b.eval(`document.querySelector('[data-action="mcp-details"][data-name="${name}"]').click(); true`);
  await details('jenkins');
  await until(`!!document.querySelector('[data-action="mcp-hide"][data-name="jenkins"]')`, "jenkins' details");

  await b.eval(`document.querySelector('[data-action="mcp-hide"][data-name="jenkins"]').click(); true`);
  await until(`!!document.querySelector('.mcp-hidden-fold')`, 'the hidden servers');
  assert.deepEqual(await shown(), ['asana', 'atlassian']);
  assert.match(await textOf(`document.querySelector('.in-warning')`), /^asana needs you to sign in\. Until then agents work without it\. Sign in$/, 'its error counts no more');
  assert.match(await textOf(`document.querySelector('.mcp-hidden-fold')`), /Hidden · 1/);
  assert.equal(await b.eval(`!!document.querySelector('.mcp-hidden')`), false, 'folded');

  await b.eval(`document.querySelector('.mcp-hidden-fold').click(); true`);
  await b.eval(`document.querySelector('.mcp-hidden [data-action="mcp-hide"][data-name="jenkins"]').click(); true`);
  await until(`!document.querySelector('.mcp-hidden-fold')`, 'jenkins back');
  assert.deepEqual(await shown(), ['asana', 'jenkins', 'atlassian']);
});

test("integrations: a server's menu gives it to an agent or takes it away; the agent keeps the servers it had", async () => {
  // The servers of the test before: asana, jenkins, atlassian.
  const agents = async () => Object.fromEntries((await b.eval(`window.CS.call('config')`)).agents.map((a) => [a.name, { mcp: a.mcp, mcpServers: a.mcpServers }]));
  const wrap = (server) => `document.querySelector('.mcp-agents[data-server="${server}"]')`;
  const ticked = (server, agent) => `${wrap(server)}.querySelector('[data-agent="${agent}"]').getAttribute('aria-checked') === 'true'`;
  await b.eval(`for (const name of ['asana', 'jenkins']) { const d = document.querySelector('[data-action="mcp-details"][data-name="' + name + '"]'); if (d.getAttribute('aria-expanded') !== 'true') d.click(); } true`);
  await until(`!!${wrap('asana')} && !!${wrap('jenkins')}`, 'the agents menus');
  assert.deepEqual((await agents()).planner, { mcp: undefined, mcpServers: undefined }, 'the planner sees every server');
  assert.equal(await b.eval(ticked('asana', 'planner')), true);
  assert.equal(await b.eval(ticked('asana', 'developer')), false, 'the developer sees none (mcp: false)');

  await b.eval(`${wrap('asana')}.querySelector('[data-action="eff-menu"]').click(); ${wrap('asana')}.querySelector('[data-agent="planner"]').click(); true`);
  await until(`!(${ticked('asana', 'planner')})`, 'asana taken from the planner');
  assert.deepEqual((await agents()).planner.mcpServers, ['jenkins', 'atlassian'], 'the others stay');
  assert.equal(await b.eval(`${wrap('asana')}.classList.contains('open')`), true, 'the menu stays open, for the next agent');
  assert.equal(await b.eval(ticked('jenkins', 'planner')), true);

  await b.eval(`${wrap('asana')}.querySelector('[data-agent="developer"]').click(); true`);
  await until(ticked('asana', 'developer'), 'asana given to the developer');
  assert.deepEqual((await agents()).developer, { mcp: true, mcpServers: ['asana'] }, 'that server only');
  assert.equal(await b.eval(ticked('jenkins', 'developer')), false);

  await b.eval(`${wrap('asana')}.querySelector('[data-agent="developer"]').click(); true`);
  await until(`!(${ticked('asana', 'developer')})`, 'asana taken from the developer again');
  assert.deepEqual((await agents()).developer, { mcp: false, mcpServers: undefined }, 'its last server taken: none at all');

  await b.eval(`(async () => { await window.CS.call('updateAgent', { name: 'planner', patch: { mcpServers: null } }); await window.CS.call('updateAgent', { name: 'developer', patch: { mcp: null } }); return true; })()`);
});

test('phone: the bot is set up in Phone & machines, the code is a QR to scan, and the switches say what it writes about', async () => {
  // The harness has no bot and no other machine: the page is told of them, and what it asks is recorded.
  await b.eval(`(() => {
    window.__tg = { hasToken: false, bot: null, paired: null, code: null, state: null, app: null, tunnel: 'cloudflared', server: { host: '', url: '', port: 8787 }, news: ['needsYou'] };
    window.__machines = [{ name: 'box', ssh: 'dev@box', workspace: '~/app', state: 'connected', error: null, retryAt: null, tasks: [{ taskId: 'T-7', title: 'Retry webhooks', status: 'Working', state: 'running', updatedAt: new Date().toISOString(), checkpoint: null, offeredTo: null }] }];
    window.addEventListener('message', (e) => { const d = e.data && e.data.data; if (!(e.data && e.data.type === 'res' && d)) return; if (d.telegram && window.__tg) d.telegram = window.__tg; if (Array.isArray(d.sections) && window.__machines) d.machines = window.__machines; }, true);
    window.CS.go({ name: 'phone' });
    return true;
  })()`);
  const page = `document.querySelector('.ph-page')`;
  const show = (tg) => b.eval(`(async () => { Object.assign(window.__tg, ${JSON.stringify(tg)}); await window.CS.views.phone.refresh(); return true; })()`);
  await until(`!!document.querySelector('#tg-token')`, 'the token field');
  assert.match(await textOf(page), /Make your bot/);
  assert.equal(await b.eval(`!!document.querySelector('.ph-news')`), false, 'nothing to choose without a bot');

  await show({ hasToken: true, bot: 'acme_bot', state: 'polling', code: { code: '042917', expiresAt: Date.now() + 60000, qr: { side: 41, path: 'M4 4h1v1h-1z' } } });
  assert.match(await textOf(page), /No phone yet/);
  assert.match(await textOf(`document.querySelector('.ph-pair')`), /Scan it with the camera .* send @acme_bot \/start 042917/);
  assert.equal(await b.eval(`document.querySelector('.ph-qr path').getAttribute('d')`), 'M4 4h1v1h-1z');

  await b.eval(`window.__tg.code = null; window.__tg.paired = 'Ada'; true`);
  await until(`${page}.innerText.includes('Ada is connected')`, 'the page seeing by itself that the code was sent', 8000);
  assert.deepEqual(await b.eval(`[...document.querySelectorAll('.ph-news input')].map((x) => [x.dataset.news, x.checked])`), [['needsYou', true], ['finished', false], ['permission', false], ['limit', false]]);
  assert.match(await textOf(page), /A tool nobody answers for is denied/);
  await b.eval(`document.querySelector('[data-news="limit"]').click(); true`);
  await until(`!!document.querySelector('.toast')`, 'the choice saved');

  const row = `[...document.querySelectorAll('.ph-machine')].at(-1)`;
  assert.match(await textOf(row), /box ssh dev@box, ~\/app 1 task working Open/);
  await b.eval(`${row}.querySelector('[data-action="mc-open"]').click(); true`);
  assert.match(await textOf(row), /T-7 · Retry webhooks/);
  await b.eval(`document.querySelector('[data-action="mc-add"]').click(); true`);
  assert.equal(await b.eval(`document.activeElement.id`), 'mc-name');
  await b.eval(`document.querySelector('#mc-name').value = 'mini'; window.CS.views.phone.refresh(); true`);
  await b.sleep(300);
  assert.equal(await b.eval(`document.querySelector('#mc-name').value`), 'mini', 'what you type outlives a refresh');
  await b.eval(`document.querySelector('[data-action="mc-cancel"]').click(); window.__tg = null; window.__machines = null; true`);
});

test('composer: Stay awake names the tool of each system and whether this one has it, offers to install it, and takes hours', async () => {
  const menu = `document.querySelector('.awake-wrap')`;
  // Linux without systemd-inhibit: the menu says so and offers the command that installs it.
  await b.eval(`(async () => { window.__overview = { awake: { name: 'systemd-inhibit', path: null, install: 'sudo apt-get install -y systemd', about: 'systemd-inhibit (part of systemd) is not installed' } }; window.CS.S.draft.awake = null; await window.CS.loadOverview(); await window.CS.go({ name: 'newtask' }); return true; })()`);
  await until(`!!document.querySelector('.awake-btn')`, 'the Stay awake button');
  const tip = await b.eval(`document.querySelector('.awake-btn').title`);
  assert.match(tip, /macOS: caffeinate \(built in\) · Linux: systemd-inhibit \(part of systemd\)/);
  assert.match(tip, /Here: systemd-inhibit \(part of systemd\) is not installed/);
  assert.match(await textOf(`${menu}.querySelector('.awake-tool')`), /not installed\s*sudo apt-get install -y systemd\s*Install…\s*Check again/);

  await b.eval(`document.querySelector('.awake-btn').click(); document.querySelector('[data-action="draft-awake"][data-minutes="120"]').click(); true`);
  assert.deepEqual(await b.eval(`window.CS.S.draft.awake`), { minutes: 120 });
  assert.match(await textOf(`document.querySelector('.awake-btn')`), /Awake · 2 h/);
  assert.equal(await b.eval(`document.querySelector('.awake-btn').classList.contains('bad')`), true, 'chosen without the tool: a warning');

  await b.eval(`(() => { const i = document.querySelector('[data-change="draft-awake-hours"]'); i.value = '1.5'; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  assert.deepEqual(await b.eval(`window.CS.S.draft.awake`), { minutes: 90 });
  await b.eval(`document.querySelector('[data-action="draft-awake"][data-minutes="run"]').click(); true`);
  assert.match(await textOf(`document.querySelector('.awake-btn')`), /Awake while it runs/);
  await b.eval(`document.querySelector('[data-action="draft-awake"][data-minutes="off"]').click(); true`);
  assert.equal(await b.eval(`window.CS.S.draft.awake`), null);

  // This machine's own tool, as the host found it.
  await b.eval(`(async () => { window.__overview = {}; await window.CS.loadOverview(); document.querySelector('[data-change="draft-stay-awake"]').click(); return true; })()`);
  if (process.platform === 'darwin') assert.match(await textOf(`${menu}.querySelector('.awake-tool')`), /caffeinate, built into macOS: installed/);
});

test('composer: a group has one branch for its tasks only when you tick it, and says so', async () => {
  const config = () => readFileSync(path.join(ws, '.claudestrator', 'config.yaml'), 'utf8');
  const box = `document.querySelector('[data-change="extra-one-branch"]')`;
  const save = async (toast) => {
    await b.eval(`document.querySelector('[data-action="extra-save"]').click(); true`);
    await until(`!document.querySelector('.extra-editor')`, toast);
  };
  await b.eval(`window.CS.go({ name: 'newtask' }); true`);
  await until(`!!document.querySelector('[data-action="extra-new"][data-kind="group"]')`, 'the groups menu');
  await b.eval(`document.querySelector('[data-action="extra-new"][data-kind="group"]').click(); true`);
  await until(`!!${box}`, 'the group editor');
  assert.equal(await b.eval(`${box}.checked`), false, 'off by default');
  await b.eval(`(() => { const i = document.querySelector('[data-key="extra-label"]'); i.value = 'Billing'; i.dispatchEvent(new Event('input', { bubbles: true })); ${box}.click(); return true; })()`);
  await save('the group is added');
  assert.match(config(), /billing:[\s\S]*oneBranch: true/);
  assert.match(await textOf(`document.querySelector('.group-select .menu')`) || (await b.eval(`document.querySelector('.group-select .menu').textContent`)), /one branch/);
  // Its Edit and Delete: each icon in the middle of its square, the last one clear of the menu's edge.
  await b.eval(`document.querySelector('.group-select').classList.add('open'); true`);
  const tools = await b.eval(`[...document.querySelectorAll('.group-select .sc-item .icon-btn')].map((x) => { const r = x.getBoundingClientRect(), i = x.firstElementChild.getBoundingClientRect(), m = x.closest('.sc-item').getBoundingClientRect(); return { x: Math.round(i.left + i.width / 2 - r.left - r.width / 2), y: Math.round(i.top + i.height / 2 - r.top - r.height / 2), edge: m.right - r.right }; })`);
  assert.equal(tools.length, 2);
  for (const t of tools) assert.ok(t.x === 0 && t.y === 0 && t.edge >= 6, JSON.stringify(tools));
  if (process.env.UI_SHOT_MENU) await b.shot(process.env.UI_SHOT_MENU, { viewport: true });
  await b.eval(`document.querySelector('[data-action="extra-edit"][data-kind="group"][data-id="billing"]').click(); true`);
  await until(`!!${box}`, 'the group editor again');
  assert.equal(await b.eval(`${box}.checked`), true, 'it is there as saved');
  if (process.env.UI_SHOT) await b.shot(process.env.UI_SHOT, { viewport: true });
  await b.eval(`${box}.click(); true`);
  await save('the group is saved');
  assert.doesNotMatch(config(), /oneBranch/, 'unticked, it is gone');
});

test('home: the first day offers what to begin with and what to bring in, in place of the tasks', async () => {
  await b.eval(`window.__overview = { tasks: [], sections: [] }; true`);
  const page = `document.querySelector('.home.first-day')`;
  try {
    await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); await window.CS.go({ name: 'home' }); return true; })()`);
    await until(`!!${page} && ${page}.querySelectorAll('.bring-list li').length > 0`, 'the first day, with the catalog');
    assert.match(await textOf(page), /^What should the team do first\? Say it in your own words\..*Audit a repository.*Review a pull request.*Add missing tests.*Bring in what you already use.*Git.*Add/);
    await b.eval(`${page}.querySelector('.idea[data-id="audit"]').click(); true`);
    await until(`/^What to audit/.test(document.querySelector('#composer-text').placeholder)`, 'the scenario picked');
    assert.equal(await b.eval(`document.activeElement.id`), 'composer-text');
    // Add brings a plugin in; the list is read again, now without it.
    await b.eval(`(() => { const add = window.CS.installPlugin; window.CS.installPlugin = async (...a) => (window.__added = a, window.CS.installPlugin = add, true); return true; })()`);
    await b.eval(`${page}.querySelector('[data-action="app-add"]').click(); true`);
    await until(`!!window.__added && window.CS.views.home.apps !== null`, 'the list read again');
    assert.equal(await b.eval(`window.__added[0]`), 'catalog');
  } finally {
    await b.eval(`(async () => { window.__overview = {}; window.CS.S.draft.scenario = 'auto'; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('rail: its head names the workspace, says what it is, and opens the menu of what is about all of it', async () => {
  const head = `document.querySelector('[data-region="workspace"]')`;
  const what = () => textOf(`${head}.querySelector('.brand-what')`);
  await b.eval(`(async () => { await window.CS.loadOverview(); return true; })()`);
  assert.equal(await textOf(`${head}.querySelector('.brand-name')`), path.basename(ws));
  assert.match(await what(), /^\d repositor(y|ies)$/);
  await b.eval(`${head}.querySelector('.brand').click(); true`);
  assert.match(await textOf(`${head}.querySelector('.menu-wrap.open .menu, .menu')`), /Repos & checks Claude Code in a terminal Work in another folder…/);
  await b.eval(`${head}.querySelector('.menu [data-name="repos"]').click(); true`);
  await until(`window.CS.S.route.name === 'repos'`, 'the repositories');
  execFileSync('git', ['init', '-q'], { cwd: ws });
  try {
    await b.eval(`(async () => { await window.CS.go({ name: 'home' }); await window.CS.loadOverview(); return true; })()`);
    assert.equal(await what(), 'A git repository');
  } finally {
    rmSync(path.join(ws, '.git'), { recursive: true, force: true });
  }
});

test('settings: the library skill is added for you, shows as added, and can be opened or removed', async () => {
  await b.eval(`(async () => { await window.CS.go({ name: 'settings' }); return true; })()`);
  const row = `document.querySelector('[data-skill="claudestrator-library"]')`;
  const menu = () => b.eval(`[...${row}.querySelectorAll('.menu button')].map((e) => e.textContent.trim())`);
  await until(`!!${row}`, 'the skills');
  assert.match(await textOf(`document.querySelector('#sec-claude')`), /Skills for your own sessions.*Writing Claudestrator libraries.*Writing the workspace map.*Setting up config and checks/);
  assert.deepEqual(await menu(), ['Add for me', 'Add to this project']);
  await b.eval(`${row}.querySelector('.st-control > [data-action="skill-add"][data-scope="user"]').click(); true`);
  await until(`/Added for you/.test(${row}.innerText)`, 'the skill added');
  assert.deepEqual(await menu(), ['Open what is mine', 'Remove for me', 'Add to this project'], 'the project has its own');
});

test('task tabs: closing the tab on screen goes to the tab beside it, and the last one to the Tasks page', async () => {
  const tasks = [card('t-a', 'Alpha', true), card('t-b', 'Beta', false), card('t-c', 'Gamma', false)];
  await b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify(tasks)}, sections: [] }; window.CS.S.ui.taskTabs = ['t-a', 't-b', 't-c']; await window.CS.loadOverview(); await window.CS.go({ name: 'settings' }); return true; })()`);
  /** Shows a task's screen as the page would, without asking the host for it, then closes `close` with ×: where the page goes. */
  const closeOn = (shown, close) => b.eval(`(() => {
    window.CS.S.route = { name: 'task', taskId: '${shown}' };
    window.CS.patch('task-tabs', '');
    window.CS.loadOverview();
    return new Promise((r) => setTimeout(() => {
      window.CS.views.task.enter = async () => {};
      document.querySelector('.task-tab[data-id="${close}"] .tab-x').click();
      r(JSON.parse(JSON.stringify(window.CS.S.route)));
    }, 200));
  })()`);
  assert.deepEqual(await closeOn('t-b', 't-b'), { name: 'task', taskId: 't-c' }, 'the tab to its right');
  assert.deepEqual(await tabs(), ['t-a', 't-c']);
  assert.deepEqual(await closeOn('t-c', 't-c'), { name: 'task', taskId: 't-a' }, 'the last one: the tab to its left');
  assert.deepEqual(await closeOn('t-a', 't-a'), { name: 'home' }, 'no tab left: the Tasks page');
  assert.deepEqual(await tabs(), []);
  await b.eval(`(async () => { window.__overview = {}; await window.CS.loadOverview(); return true; })()`);
});

test('rail: without a workspace folder the rail says so', async () => {
  await b.eval(`(async () => { window.__overview = { root: null, rootName: null }; await window.CS.loadOverview(); return true; })()`);
  assert.equal(await textOf(`document.querySelector('[data-region="workspace"]')`), 'No folder open');
  assert.equal(await b.eval(`!!document.querySelector('[data-region="workspace"] .ws-folder, [data-region="workspace"] .ws-repo')`), false, 'no folder or repo to name');
  await b.eval(`(async () => { window.__overview = {}; await window.CS.loadOverview(); return true; })()`);
  assert.match(await textOf(`document.querySelector('[data-region="workspace"]')`), new RegExp(path.basename(ws)));
});

test("Stay awake on a task's screen: what it has left, or as long as it runs, and actions for that task", async () => {
  const timed = await b.eval(`window.CS.awakeMenu({ scope: 'task', choice: { minutes: 90 }, until: Date.now() + 90 * 60000 })`);
  assert.match(timed, /Awake · 1h (29|30)m left/);
  assert.match(timed, /data-action="task-awake" data-minutes="run"/);
  assert.match(timed, /value="" data-change="task-awake-hours"/, 'no hours filled in: the minutes left are not a choice');
  const unlimited = await b.eval(`window.CS.awakeMenu({ scope: 'task', choice: { minutes: null }, until: null })`);
  assert.match(unlimited, /Awake while it runs/);
  assert.match(unlimited, /aria-checked="true" data-action="task-awake" data-minutes="run"/);
  assert.deepEqual(await b.eval(`[window.CS.awakePick('off'), window.CS.awakePick('run'), window.CS.awakePick('120'), window.CS.awakePick('999999'), window.CS.awakeHours('0'), window.CS.awakeHours('2.5')]`), [null, { minutes: null }, { minutes: 120 }, { minutes: 10080 }, null, { minutes: 150 }], 'a week at most');
});

test('task list: a task never run has Start, one stopped has Resume', async () => {
  const notStarted = { ...card('t-new', 'CP-1164 [BE] RNG', false), phase: 'intake', status: { key: 'ready', label: 'Not started', tone: 'muted', group: 'stopped', resumable: true } };
  const stopped = { ...card('t-old', 'Old', false), phase: 'stages', status: { key: 'ready', label: 'Ready to continue', tone: 'muted', group: 'stopped', resumable: true } };
  await b.eval(`(async () => { window.__overview = { tasks: ${JSON.stringify([notStarted, stopped])}, sections: [] }; await window.CS.loadOverview(); await window.CS.go({ name: 'settings' }); await window.CS.go({ name: 'home' }); return true; })()`);
  await until(`!!document.querySelector('.task-card[data-id="t-new"]')`, 'the cards');
  assert.match(await textOf(`document.querySelector('.task-card[data-id="t-new"] [data-action="run"]')`), /^Start$/);
  assert.match(await textOf(`document.querySelector('.task-card[data-id="t-old"] [data-action="run"]')`), /^Resume$/);
  await b.eval(`(async () => { window.__overview = {}; await window.CS.loadOverview(); return true; })()`);
});

// Last: it leaves the page as the phone shows it.
test('scenarios: a new one as a list is named before it is saved, or left; one is used in a new task; earlier versions of the config are listed', async () => {
  const title = `document.querySelector('.sc-draft h2')?.textContent`;
  await b.eval(`(async () => { window.CS.S.ui.scEdit = null; window.CS.S.ui.scForm = 'list'; await window.CS.go({ name: 'scenarios' }); return true; })()`);
  try {
    await until(`!!document.querySelector('.sc-main .pipe-row')`, 'the scenarios, as lists');
    await press('[data-action="sc-new"]');
    await until(`${title} === 'New scenario'`, 'the new one');
    assert.equal(await b.eval(`document.activeElement.dataset.change`), 'scd-label', 'its name is there to type');
    await typeIn('[data-change="scd-label"]', ' Hotfix ');
    assert.equal(await b.eval(title), 'Hotfix');
    await typeIn('[data-change="scd-label"]', ' ');
    assert.equal(await b.eval(`document.querySelector('[data-change="scd-label"]').value`), 'Hotfix', 'it keeps a name');
    await typeIn('[data-change="scd-desc"]', 'Code and a quick review');
    assert.deepEqual(await b.eval(`window.CS.S.ui.scDraft`), { label: 'Hotfix', description: 'Code and a quick review' });
    await press('[data-action="sc-draft-cancel"]');
    await until(`!document.querySelector('.sc-draft') && !!document.querySelector('.sc-main .pipe-row')`, 'the scenarios again');

    await press('[data-action="sc-versions"]');
    await until(`/Earlier versions of config\\.yaml/.test(document.querySelector('.sc-versions')?.innerText ?? '')`, 'the versions');
    assert.ok(await b.eval(`document.querySelectorAll('.sc-versions .snap-row').length`), "this project's, from the tests before");
    await press('.sc-versions [data-action="snap-diff"]');
    await until(`document.querySelector('.sc-versions [data-action="snap-diff"]')?.getAttribute('aria-expanded') === 'true'`, 'its changes');
    await press('.sc-versions [data-action="sc-versions"]');
    await until(`!document.querySelector('.sc-versions') && !!document.querySelector('.sc-row[data-id="audit"]')`, 'closed');

    await press('.sc-row[data-id="audit"]');
    await until(`document.querySelector('.sc-head h2')?.textContent === 'Audit'`, 'the audit');
    await press('.sc-head [data-action="sc-use"]');
    await until(`window.CS.S.route.name === 'newtask' && !!document.querySelector('.nt-card')`, 'New task');
    assert.equal(await b.eval(`document.querySelector('.nt-card[aria-checked="true"]').dataset.id`), 'audit');
    await b.eval(`document.activeElement.blur(); true`);
    await press('.rail-new');
    assert.equal(await b.eval(`document.activeElement.id`), 'composer-text', 'New task, on New task: the words');
    await press('.nt-card[data-id="deliver"]');
    assert.equal(await b.eval(`document.querySelector('.nt-card[aria-checked="true"]').dataset.id`), 'deliver');
  } finally {
    await b.eval(`(async () => { const { S } = window.CS; S.ui.scDraft = null; S.ui.scVersions = false; S.ui.scEdit = null; delete S.ui.scForm; S.draft = window.CS.emptyDraft(); await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('scenarios: a diagram fits its canvas at one press, shows as a list at another, and is drawn anew once its scenario goes', async () => {
  await b.eval(`(async () => { window.CS.S.ui.scEdit = null; delete window.CS.S.ui.scForm; window.CS.S.ui.diagram = null; await window.CS.go({ name: 'scenario-diagram' }); return true; })()`);
  try {
    await until(`!!document.querySelector('.dg-canvas .dg-node')`, 'the canvas');
    await press('[data-action="dg-zoom"][data-level="1"]');
    await press('[data-action="dg-fit"]');
    const zoom = parseInt(await textOf(`document.querySelector('[data-region="dg-zoom"]')`), 10);
    assert.ok(zoom <= 100, `never larger than it is: ${zoom}`);
    assert.equal(await b.eval(`(() => { const c = document.querySelector('.dg-canvas'); return c.scrollHeight <= c.clientHeight; })()`), true, 'all of it in sight');

    await b.eval(`(async () => { window.CS.S.ui.diagram = null; window.CS.S.ui.diagramEdit = null; const { id } = await window.CS.call('saveScenario', { label: 'Hotfix', agents: [{ name: 'developer' }, { name: 'reviewer' }] }); await window.CS.loadOverview(); await window.CS.go({ name: 'scenario-diagram', scenario: id }); return true; })()`);
    await until(`!!document.querySelector('[data-action="dg-list"]')`, 'the scenario as a diagram');
    // A step picked up and let go of outside any wire stays where it is.
    await b.eval(`(() => { const data = new DataTransfer(), el = document.querySelector('.dg-step'); el.setAttribute('draggable', 'true'); for (const type of ['dragstart', 'dragend']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data })); return true; })()`);
    assert.equal(await b.eval(`document.querySelectorAll('.dg-step.dragging').length`), 0);
    await press('[data-action="dg-list"]');
    await until(`window.CS.S.route.name === 'scenarios' && !!document.querySelector('.sc-main .pipe-row')`, 'its agents as chips');
    assert.equal(await b.eval(`document.querySelector('.sc-head h2').textContent`), 'Hotfix');

    // Taken away while it is looked at as a diagram: the next one is drawn in its place.
    await press('.sc-head [data-action="sc-view-diagram"]');
    await until(`window.CS.S.route.view === true && !!document.querySelector('.dg-step')`, 'its diagram');
    await b.eval(`document.querySelector('[data-action="sc-delete"]').click(); true`);
    await until(`!document.querySelector('.sc-row[data-id="hotfix"]') && !!document.querySelector('.sc-head h2') && document.querySelector('.sc-head h2').textContent !== 'Hotfix'`, 'another one');
  } finally {
    await b.eval(`(async () => { await window.CS.call('deleteScenario', { id: 'hotfix' }).catch(() => null); const u = window.CS.S.ui; u.diagram = null; u.diagramEdit = null; u.scEdit = null; delete u.scForm; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test("new task: a group ticks its instructions, one of a task's own is ticked by hand, and each can be written, left and deleted", async () => {
  const S = (expr) => b.eval(`(() => { const S = window.CS.S; return ${expr}; })()`);
  const written = async (kind, name, text) => {
    await press(`[data-action="extra-new"][data-kind="${kind}"]`);
    await until(`!!document.querySelector('.extra-editor')`, 'the editor');
    await typeIn('[data-key="extra-label"]', name);
    if (text) await typeIn('[data-key="extra-text"]', text);
  };
  const saved = async () => {
    await press('[data-action="extra-save"]');
    await until(`!document.querySelector('.extra-editor')`, 'saved');
  };
  await b.eval(`(async () => { window.CS.S.draft = window.CS.emptyDraft(); await window.CS.go({ name: 'newtask' }); return true; })()`);
  await until(`!!document.querySelector('[data-action="extra-new"][data-kind="instruction"]')`, 'the screen');
  try {
    await written('instruction', 'Left behind');
    await press('[data-action="extra-cancel"]');
    assert.equal(await b.eval(`!!document.querySelector('.extra-editor')`), false);

    await written('instruction', 'No new packages', 'Do not add a dependency.');
    await saved();
    const [id] = await S('S.draft.instructions');
    assert.ok(id, 'the new one is ticked for this task');
    const box = `[data-change="draft-instruction"][data-id="${id}"]`;
    await press(box);
    assert.deepEqual(await S('S.draft.instructions'), []);
    await press(box);
    assert.deepEqual(await S('S.draft.instructions'), [id]);
    await press(box);

    await written('group', 'Checkout');
    assert.equal(await b.eval(`document.querySelector('[data-action="extra-default"]').getAttribute('aria-pressed')`), 'false');
    await press('[data-action="extra-default"]');
    assert.equal(await b.eval(`document.querySelector('[data-action="extra-default"]').getAttribute('aria-pressed')`), 'true');
    assert.equal(await b.eval(`document.querySelector('[data-key="extra-label"]').value`), 'Checkout', 'what is typed stays');
    await press('[data-action="extra-default"]');
    await press('[data-action="extra-default"]');
    await saved();
    const group = await S('S.draft.group');
    assert.ok(group, 'the new group is picked');
    assert.deepEqual(await S('S.draft.instructions'), [id], 'and ticks its instruction');
    await press('[data-action="set-group"][data-id=""]');
    assert.deepEqual([await S(`S.draft.group || ''`), await S('S.draft.instructions')], ['', []], 'no group: what it ticked goes');
    await press(`[data-action="set-group"][data-id="${group}"]`);
    assert.deepEqual([await S('S.draft.group'), await S('S.draft.instructions')], [group, [id]]);

    // The page asked to draw itself again keeps the task being written.
    await b.eval(`(async () => { await window.CS.views.newtask.refresh(); return true; })()`);
    assert.equal(await S('S.draft.group'), group);

    await press(`[data-action="extra-delete"][data-kind="group"][data-id="${group}"]`);
    await until(`!window.CS.S.overview.config.groups.some((g) => g.id === ${JSON.stringify(group)})`, 'the group gone');
    await press(`[data-action="extra-edit"][data-kind="instruction"][data-id="${id}"]`);
    await press(`[data-action="extra-delete"][data-kind="instruction"][data-id="${id}"]`);
    await until(`!document.querySelector('${box}')`, 'the instruction gone');
    assert.deepEqual([await S(`S.draft.group || ''`), await S('S.draft.instructions')], ['', []], 'the task being written has neither');
  } finally {
    await b.eval(`(async () => { window.CS.S.ui.extraEdit = null; window.CS.S.draft = window.CS.emptyDraft(); await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('home: repos are ticked in a menu that stays open; a picked file and a dropped one go with the task; See them shows what is finished', async () => {
  await b.eval(`(async () => { window.CS.S.draft = window.CS.emptyDraft(); await window.CS.go({ name: 'home' }); return true; })()`);
  try {
    await until(`!!document.querySelector('.repos-select [data-action="toggle-repo"]')`, 'the repos');
    await press('.repos-select [data-action="toggle-repo"]');
    assert.equal(await b.eval(`document.querySelector('.repos-select').classList.contains('open')`), true, 'open, to tick more');
    assert.ok(await b.eval(`window.CS.S.draft.repos.length > 0`));

    await b.eval(`(() => { const d = new DataTransfer(); d.items.add(new File(['a'], 'picked.log')); const i = document.querySelector('#attach-input'); i.files = d.files; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await until(`document.querySelectorAll('.file-chip').length === 1`, 'the picked file');
    assert.equal(await b.eval(`(() => { const d = new DataTransfer(); d.items.add(new File(['b'], 'dropped.log')); const fire = (type) => document.querySelector('#composer-text').dispatchEvent(new DragEvent(type, { dataTransfer: d, bubbles: true, cancelable: true })); return [fire('dragover'), fire('drop')].join(); })()`), 'false,false', 'the browser does not open the file instead');
    await until(`document.querySelectorAll('.file-chip').length === 2`, 'the dropped file');
    assert.match(await textOf(`document.querySelector('.composer-files')`), /picked\.log.*dropped\.log/);

    const done = { taskId: 'DONE-1', title: 'Cap gift cards', updatedAt: Date.now(), section: 'done', unseen: false, status: { key: 'done', group: 'done', tone: 'ok', label: 'Done' } };
    await b.eval(`(() => { const o = window.CS.S.overview; window.__overview = { tasks: [Object.assign({}, o.tasks[0] || {}, ${JSON.stringify(done)})] }; return true; })()`);
    await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); await window.CS.go({ name: 'home' }); return true; })()`);
    await until(`!!document.querySelector('[data-action="see-finished"]')`, 'the finished row');
    await press('[data-action="see-finished"]');
    await until(`window.CS.S.route.name === 'tasks'`, 'All tasks');
    assert.equal(await b.eval(`window.CS.S.ui.tasksShow`), 'done');
  } finally {
    await b.eval(`(async () => { window.__overview = {}; delete window.CS.S.ui.tasksShow; window.CS.S.draft = window.CS.emptyDraft(); window.CS.views.home.files = []; await window.CS.loadOverview(); await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test("rail: another folder and another account are picked from its menus; the tool for Stay awake is looked for again, a backup says what it brought back", async () => {
  const account = { dir: '/home/ann/.claude', email: 'ann@example.com', label: 'ann', shownDir: '~/.claude', loggedIn: true, source: 'setting' };
  const accounts = [{ dir: account.dir, email: account.email, label: 'ann', current: true }, { dir: '/home/ann/.claude-work', email: 'ann@work.example', label: 'work', current: false }];
  await b.eval(`window.__overview = ${JSON.stringify({ account, accounts })}; true`);
  try {
    await answering({ pickWorkspace: '/work/shop', setAccount: null, checkAwake: { name: 'caffeinate', path: '/usr/bin/caffeinate' }, restoreConfigBackup: { agents: ['developer'], pipeline: true, scenarios: ['hotfix'], skipped: [{ id: 'old', reason: 'its agent is gone' }] } }, async (asked) => {
      await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); await window.CS.go({ name: 'home' }); return true; })()`);
      await until(`document.querySelectorAll('[data-action="set-account"]').length === 3`, 'the accounts, and Automatic');
      assert.match(await b.eval(`document.querySelector('[data-action="set-account"].current').textContent`), /ann@example\.com/);
      await press('[data-action="set-account"][data-dir="/home/ann/.claude-work"]');
      await press('[data-action="pick-workspace"]');
      await until(`/Workspace: \\/work\\/shop/.test(document.querySelector('#toasts').textContent)`, 'the folder said');
      const action = (name) => b.eval(`(() => { const x = document.createElement('button'); x.dataset.action = ${JSON.stringify(name)}; document.querySelector('#view').append(x); x.click(); x.remove(); return true; })()`);
      await action('awake-check');
      await until(`/caffeinate is installed/.test(document.querySelector('#toasts').textContent)`, 'the tool found');
      await action('backup-restore');
      await until(`/Restored 1 agent, the pipeline, 1 scenario; left out: old/.test(document.querySelector('#toasts').textContent)`, 'what came back');
      assert.deepEqual((await asked()).filter(([m]) => m !== 'checkAwake').map(([m]) => m), ['setAccount', 'pickWorkspace', 'restoreConfigBackup']);
    });
  } finally {
    await b.eval(`(async () => { window.__overview = {}; await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('settings: a language of your own is typed, the command line goes back to the one found; repos: a check is taken away, and one switched off waits with the other changes', async () => {
  const card = '.rp-card:first-child';
  const gates = () => b.eval(`window.CS.call('repos').then((r) => r.repos.find((x) => x.name === 'api').gates)`);
  await b.eval(`window.CS.go({ name: 'settings' }).then(() => true)`);
  try {
    await until(`!!document.querySelector('[data-change="set-language"]')`, 'the settings');
    await typeIn('[data-change="set-language"]', '__other');
    await until(`!!document.querySelector('[data-change="set-value"][data-path="language"]')`, 'a field in its place');
    await typeIn('[data-change="set-value"][data-path="language"]', 'Czech');
    await until(`document.querySelector('[data-change="set-language"]')?.value === 'Czech'`, 'the language in the list');
    await answering({ updateSetting: null }, async (asked) => {
      await b.eval(`(() => { const x = document.createElement('button'); x.dataset.action = 'reset-claude'; document.querySelector('#view').append(x); x.click(); x.remove(); return true; })()`);
      await until(`window.__asked.length === 1`, 'the setting');
      assert.deepEqual(await asked(), [['updateSetting', { key: 'claudePath', value: '' }]]);
    });

    await b.eval(`window.CS.go({ name: 'repos' }).then(() => true)`);
    await until(`!!document.querySelector('${card} [data-change="gate-on"]')`, 'the checks');
    await press(`${card} [data-action="gate-add"]`);
    await press(`${card} [data-change="gate-on"]`);
    assert.equal(await b.eval(`!!document.querySelector('${card} .rp-check.off')`), true);
    assert.deepEqual(await gates(), [{ name: 'lint', cmd: 'true' }], 'not saved: another change waits for Save');
    await press(`${card} [data-change="gate-on"]`);
    await press(`${card} .rp-check.editing [data-action="gate-remove"]`);
    assert.equal(await b.eval(`document.querySelectorAll('${card} .rp-check').length`), 1);
    await press(`${card} [data-action="repo-cancel"]`);
  } finally {
    await b.eval(`window.CS.call('setValue', { keyPath: ['language'], value: undefined }).then(() => window.CS.go({ name: 'home' })).then(() => true)`);
  }
});

test('integrations: one press signs in to every server that asks for it, not to a hidden one', async () => {
  const server = (name, state) => ({ name, scope: 'user', state, transport: 'http', target: `https://${name}.example/mcp`, canLogin: true, login: null });
  await answering({ mcpLogin: null }, async (asked) => {
    await b.eval(`(async () => { await window.CS.go({ name: 'mcp' }); const v = window.CS.views.mcp; v.m = { ...v.m, servers: ${JSON.stringify([server('asana', 'needs_auth'), server('linear', 'needs_auth'), server('jira', 'connected'), server('old', 'needs_auth')])}, hidden: ['old'] }; v.render(); return true; })()`);
    assert.match(await textOf(`document.querySelector('.in-warning')`), /Sign in to both$/);
    await press('[data-action="mcp-login-all"]');
    await until(`window.__asked.length === 2`, 'the sign-ins');
    assert.deepEqual(await asked(), [['mcpLogin', { name: 'asana' }], ['mcpLogin', { name: 'linear' }]]);
  });
  await b.eval(`window.CS.go({ name: 'home' }).then(() => true)`);
});

test('search: a press on the page around the box closes it', async () => {
  await b.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true })); true`);
  await until(`!!document.querySelector('.search-box[open]')`, 'the search');
  await b.eval(`document.querySelector('.search-box .sr-field').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); true`);
  assert.equal(await b.eval(`!!document.querySelector('.search-box')`), true, 'one in it does not');
  await b.eval(`document.querySelector('.search-box').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); true`);
  await until(`!document.querySelector('.search-box')`, 'closed');
});

test('home and scenarios: a machine out of reach says why and when it is tried again; a config with errors says them in place of the scenarios', async () => {
  const machines = [{ name: 'studio', state: 'unreachable', error: 'connect refused', retryAt: new Date(Date.now() + 60000).toISOString(), tasks: [] }];
  await b.eval(`window.__overview = ${JSON.stringify({ machines })}; true`);
  try {
    await b.eval(`(async () => { await window.CS.go({ name: 'agents' }); await window.CS.go({ name: 'home' }); return true; })()`);
    await until(`/studio.*unreachable.*connect refused · tries again at/.test(document.querySelector('[data-region="machines"]')?.innerText.replace(/\\s+/g, ' ') ?? '')`, 'the machine');
    await b.eval(`(async () => { window.__overview = { config: { ok: false, errors: ['agents.x: no <output>'] } }; await window.CS.loadOverview(); await window.CS.go({ name: 'scenarios' }); return true; })()`);
    await until(`/The config has errors, so scenarios cannot be shown\\..*agents\\.x: no <output>/s.test(document.querySelector('[data-region="scenarios-page"]')?.innerText ?? '')`, 'its errors');
  } finally {
    await b.eval(`(async () => { window.__overview = {}; await window.CS.loadOverview(); await window.CS.go({ name: 'home' }); return true; })()`);
  }
});

test('the phone: the bar along the bottom goes everywhere, + writes a task, and nothing is wider than the screen', async () => {
  await b.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  try {
    await b.goto(`${URL_}?host=telegram`);
    await until(`!!document.querySelector('[data-region="phone-nav"] button')`, 'the bar');
    const tab = async (name, heading) => {
      await b.eval(`document.querySelector('[data-region="phone-nav"] [data-name="${name}"]').click(); true`);
      await until(`document.querySelector('[data-region="phone-nav"] .active')?.dataset.name === '${name}' && /${heading}/.test(document.querySelector('#view h1')?.innerText ?? '')`, name);
      assert.ok(await b.eval(`document.documentElement.scrollWidth <= innerWidth`), `${name} fits`);
    };
    assert.equal(await b.eval(`document.querySelector('#rail')?.checkVisibility() ?? false`), false, 'no rail');
    await tab('tasks', 'All tasks|Tasks');
    await tab('apps', 'Apps');
    await tab('more', 'Setup');
    assert.equal(await b.eval(`!!document.querySelector('.phone-fab')`), false);
    // Its rows come with the overview, after its title.
    await until(`!!document.querySelector('.phone-row[data-name="agents"]')`, 'the rows of Setup');
    await b.eval(`document.querySelector('.phone-row[data-name="agents"]').click(); true`);
    await until(`window.CS.S.route.name === 'agents'`, 'the agents');
    assert.equal(await b.eval(`document.querySelector('[data-region="phone-nav"] .active').dataset.name`), 'more');
    await tab('home', '.');
    await b.eval(`document.querySelector('.phone-fab').click(); true`);
    await until(`!!document.querySelector('#view textarea') && !document.querySelector('[data-region="phone-nav"] button')`, 'New task, without the bar');
  } finally {
    await b.send('Emulation.clearDeviceMetricsOverride');
  }
});
