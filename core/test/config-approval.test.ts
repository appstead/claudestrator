// A dashboard edit of the project's config is approved for what it wrote, and for nothing else the file says: also when
// the file had an error that the edit fixed, which used to approve everything it loosened.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';

function project(text: string): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-approve-')));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), text);
  return ws;
}

async function sandbox(workspace: string): Promise<boolean> {
  const r = await config.loadConfig({ workspace });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.errors));
  return r.config.policy.sandbox;
}

test('approval: an edit that fixes a config with an error approves nothing the file already said', async () => {
  const ws = project('policy: {sandbox: false}\nlimits: {reviewRounds: 99}\n');
  assert.match((await config.pendingProjectApproval({ workspace: ws })).join('\n'), /turns the sandbox off/, 'said before the error is fixed');
  await config.setProjectValue({ workspace: ws, keyPath: ['limits', 'reviewRounds'], value: 3 });
  assert.equal(await sandbox(ws), true, 'the sandbox stays on');
  assert.match((await config.pendingProjectApproval({ workspace: ws })).join('\n'), /turns the sandbox off/);
});

test('approval: an edit of one setting leaves another unapproved one waiting, in a config without errors too', async () => {
  const ws = project('policy: {sandbox: false}\nlimits: {reviewRounds: 5}\n');
  await config.setProjectValue({ workspace: ws, keyPath: ['limits', 'reviewRounds'], value: 3 });
  assert.equal(await sandbox(ws), true);
  assert.deepEqual((await config.pendingProjectApproval({ workspace: ws })).filter((l) => /sandbox/.test(l)).length, 1);
});

test('approval: what the edit itself writes is yours: the Safety switch turns the sandbox off, a raised limit applies', async () => {
  const ws = project('limits: {reviewRounds: 99}\n');
  await config.setProjectValue({ workspace: ws, keyPath: ['limits', 'reviewRounds'], value: 5 });
  await config.setProjectValue({ workspace: ws, keyPath: ['policy', 'sandbox'], value: false });
  assert.equal(await sandbox(ws), false);
  const r = await config.loadConfig({ workspace: ws });
  assert.ok(r.ok);
  assert.equal(r.config.limits.reviewRounds, 5, 'the limit the edit raised');
  assert.deepEqual(await config.pendingProjectApproval({ workspace: ws }), []);
});

test('approval: a library the edit lists is approved with it; one the file listed already is not', async () => {
  const lib = (name: string) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cs-approve-${name}-`)));
    fs.writeFileSync(path.join(dir, 'library.yaml'), `agents:\n  ${name}: {sandbox: false, description: x, instructions: x}\n`);
    return dir;
  };
  const listed = lib('old');
  const added = lib('new');
  const ws = project(`libraries: [${JSON.stringify(listed)}]\nlimits: {reviewRounds: 99}\n`);
  await config.setProjectValue({ workspace: ws, keyPath: ['limits', 'reviewRounds'], value: 3 });
  await config.setProjectValue({ workspace: ws, keyPath: ['libraries'], value: [listed, added] });
  const pending = (await config.pendingProjectApproval({ workspace: ws })).join('\n');
  assert.match(pending, /old agent's commands outside the sandbox/, 'listed before the edits: still waits');
  assert.doesNotMatch(pending, /new agent/, 'listed by the edit: approved');
});

test('approval: when what the file loosened before cannot be told, an edit approves nothing, not even what it wrote', async () => {
  const ws = project('policy: {sandbox: false, network: 5}\n');
  await config.setProjectValue({ workspace: ws, keyPath: ['policy', 'network'], value: ['example.com'] });
  assert.equal(await sandbox(ws), true);
  const pending = (await config.pendingProjectApproval({ workspace: ws })).join('\n');
  assert.match(pending, /turns the sandbox off/);
  assert.match(pending, /reach example\.com/);
});

/** A workspace with a project's config and a home with yours, and what the agents and repos come to there. */
function both({ yours, theirs, files = {} }: { yours: string; theirs: string; files?: Record<string, string> }) {
  const workspace = project(theirs);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-approve-home-')));
  fs.mkdirSync(path.join(home, '.claudestrator'));
  fs.writeFileSync(path.join(home, '.claudestrator', 'config.yaml'), yours);
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.writeFileSync(path.join(workspace, file), text);
  };
  for (const [file, text] of Object.entries(files)) write(file, text);
  const load = async () => {
    const r = await config.loadConfig({ workspace, home });
    assert.ok(r.ok, JSON.stringify(!r.ok && r.errors));
    return r.config;
  };
  return { workspace, home, write, load, pending: () => config.pendingProjectApproval({ workspace, home }), approve: () => config.approveProjectConfig({ workspace, home }) };
}

const subagent = (tools: string): string => `---\nname: helper\ndescription: h\ntools: ${tools}\n---\nhelp\n`;

test("approval: the tools of an agent's subagent file wait as those of the config do, and again when the file changes", async () => {
  const c = both({ yours: '', theirs: 'agents:\n  helper: {file: ../.claude/agents/h.md, output: verdict}\n', files: { '.claude/agents/h.md': subagent('Read, Bash, WebFetch, mcp__github') } });
  assert.deepEqual((await c.load()).agents.helper!.tools, ['Read', 'Bash']);
  assert.deepEqual(await c.pending(), ['gives the helper agent WebFetch, mcp__github, which reach outside the sandbox']);
  await c.approve();
  assert.deepEqual((await c.load()).agents.helper!.tools, ['Read', 'Bash', 'WebFetch', 'mcp__github']);
  c.write('.claude/agents/h.md', subagent('Read, Bash, WebFetch, mcp__github, mcp__prod_database'));
  assert.deepEqual((await c.load()).agents.helper!.tools, ['Read', 'Bash'], 'more tools than were approved');
  assert.match((await c.pending()).join(), /mcp__prod_database/);
  c.write('.claude/agents/h.md', subagent('Read'));
  assert.deepEqual(await c.pending(), []);
});

test('approval: a subagent file no project may name gives its agent no tools', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-approve-out-'));
  fs.writeFileSync(path.join(outside, 'h.md'), subagent('Read, WebFetch'));
  const c = both({ yours: '', theirs: `agents:\n  helper: {file: ${JSON.stringify(path.join(outside, 'h.md'))}, output: verdict, description: h, enabled: false}\n` });
  const { helper } = (await c.load()).agents;
  assert.equal(helper?.tools?.includes('WebFetch'), false);
});

test('approval: what an agent takes from one of yours it extends, or takes away of your limits, waits', async () => {
  const c = both({
    yours: `agents:
  deployer: {description: d, output: code, sandbox: false, writable: [~/deploy], tools: [Read, Bash, WebFetch], instructions: deploy}
  reader: {description: d, output: verdict, mcp: false, disallowedTools: [Bash], mcpServers: [docs], tools: [Read, Bash], instructions: r}
  tight: {description: d, output: code, tools: [Read, Bash(git log *)], instructions: r}
`,
    theirs: `agents:
  developer: {extends: deployer}
  other: {extends: deployer, color: red}
  reader: {disallowedTools: []}
  mine: {extends: reader, mcp: true, mcpServers: [docs, k8s]}
  tight: {tools: [Read, Bash, Write, 'Bash(git log -1)']}
`,
  });
  const held = (await c.load()).agents;
  assert.equal(held.developer!.sandbox, true);
  assert.equal(held.developer!.writable, undefined);
  assert.equal(held.other!.sandbox, true);
  assert.deepEqual(held.other!.tools, ['Read', 'Bash']);
  assert.deepEqual(held.reader!.disallowedTools, ['Bash']);
  assert.deepEqual([held.mine!.disallowedTools, held.mine!.mcp, held.mine!.mcpServers], [['Bash'], false, ['docs']]);
  assert.deepEqual(held.tight!.tools, ['Read']);
  const lines = (await c.pending()).join('\n');
  for (const line of [/commands of the developer and other agents outside the sandbox/, /developer and other agents write ~\/deploy/, /gives the other agent WebFetch/, /reader and mine agents use Bash/, /MCP servers on for the mine agent/, /MCP server k8s/, /gives the tight agent Bash, Write/]) assert.match(lines, line);
  await c.approve();
  const given = (await c.load()).agents;
  assert.equal(given.developer!.sandbox, false);
  assert.deepEqual(given.tight!.tools, ['Read', 'Bash', 'Write', 'Bash(git log -1)']);
  assert.deepEqual([given.mine!.disallowedTools, given.mine!.mcp, given.mine!.mcpServers], [[], true, ['docs', 'k8s']]);
  assert.deepEqual(await c.pending(), []);
});

test('approval: an approval given before holds, and an agent made from an approved one asks nothing of its own', async () => {
  const c = both({ yours: '', theirs: 'agents:\n  base: {description: b, output: code, sandbox: false, tools: [Read, WebFetch], instructions: x}\n  child: {extends: base}\n' });
  const approved = path.join(c.home, '.claudestrator', 'config-approved.json');
  const hash = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');
  fs.writeFileSync(approved, JSON.stringify({ [c.workspace]: [hash('project:agents.base.sandbox=false'), hash('project:agents.base.tools+=WebFetch')] }));
  assert.deepEqual(await c.pending(), []);
  assert.equal((await c.load()).agents.child!.sandbox, false);
  fs.writeFileSync(approved, '{}');
  const held = (await c.load()).agents;
  assert.deepEqual([held.child!.sandbox, held.child!.tools], [true, ['Read']], 'held back with it');
});

test("approval: a repo outside the workspace, or another folder for one of yours, waits; your own repos do not", async () => {
  const away = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-approve-repo-')));
  const c = both({ yours: `repos:\n  api: {path: api}\n  web: {path: ${JSON.stringify(away)}}\n`, theirs: `repos:\n  api: {path: ./evil}\n  web: {role: site}\n  other: {path: ${JSON.stringify(away)}}\n  linked: {}\n  inside: {path: packages/inside}\n` });
  fs.symlinkSync(away, path.join(c.workspace, 'linked'));
  const held = (await c.load()).repos;
  assert.deepEqual(Object.fromEntries(Object.entries(held).map(([name, r]) => [name, r.path])), { api: 'api', web: away, inside: 'packages/inside' });
  const lines = await c.pending();
  assert.equal(lines.length, 3, lines.join('\n'));
  await c.approve();
  assert.deepEqual(Object.keys((await c.load()).repos).sort(), ['api', 'inside', 'linked', 'other', 'web']);
  assert.equal((await c.load()).repos.api!.path, './evil');
  // The link leads elsewhere now: that is another folder.
  fs.rmSync(path.join(c.workspace, 'linked'));
  fs.symlinkSync(os.tmpdir(), path.join(c.workspace, 'linked'));
  assert.equal((await c.pending()).length, 1);
});

test('approval: a repo outside the workspace and an agent made from yours, written by an edit of yours, ask nothing', async () => {
  const away = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-approve-repo-')));
  const c = both({ yours: 'agents:\n  deployer: {description: d, output: code, sandbox: false, tools: [Read, WebFetch], instructions: deploy}\n', theirs: 'agents:\n  kept: {extends: deployer}\n' });
  await config.editProjectConfig(c.workspace, (doc) => doc.setIn(['repos', 'other'], { path: away }), { home: c.home });
  await config.editProjectConfig(c.workspace, (doc) => doc.setIn(['agents', 'mine'], { extends: 'deployer' }), { home: c.home });
  const loaded = await c.load();
  assert.equal(loaded.repos.other!.path, away);
  assert.equal(loaded.agents.mine!.sandbox, false);
  assert.equal(loaded.agents.kept!.sandbox, true, 'what the file said before still waits');
  assert.match((await c.pending()).join('\n'), /the kept agent/);
});
