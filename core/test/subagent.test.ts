// An agent whose instructions are a Claude Code subagent file (`file:`): what it reads of the file, and what the
// config, the dashboard's edits and a move to a library do with it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';
import * as libraries from '../src/library';
import { parseSubagent } from '../src/subagent';
import { validateConfigLayer } from '../src/protocol';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
process.env.HOME = tmp('cs-sub-home-');

const REVIEWER_MD = `---
name: prowl-reviewer
description: Reviews a pull request for correctness.
tools: Read, Grep, Glob
model: opus
---

You review a pull request with fresh eyes.
`;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A workspace whose .claudestrator/config.yaml holds `yaml`, with `files` written relative to the workspace. */
function workspace(yaml: string, files: Record<string, string> = {}): string {
  const ws = tmp('cs-sub-');
  write(config.projectConfigFile(ws), yaml);
  for (const [rel, text] of Object.entries(files)) write(path.join(ws, rel), text);
  return ws;
}

function passed<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  assert.ok(r.ok, JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
}

test('subagent: the frontmatter gives name, description, model and tools; the rest is the instructions', () => {
  const s = parseSubagent(REVIEWER_MD);
  assert.deepEqual(s.fields, { name: 'prowl-reviewer', description: 'Reviews a pull request for correctness.', model: 'opus', tools: ['Read', 'Grep', 'Glob'] });
  assert.equal(s.body, 'You review a pull request with fresh eyes.');
  assert.equal(s.problem, undefined);

  assert.deepEqual(parseSubagent('---\ntools: [Read, Bash]\nmodel: inherit\n---\nBody').fields, { tools: ['Read', 'Bash'] }, '`inherit` is no model of its own');
  assert.deepEqual(parseSubagent('Just instructions.\n'), { fields: {}, body: 'Just instructions.' });
  assert.deepEqual(parseSubagent('﻿---\r\nname: x\r\n---\r\nBody\r\n'), { fields: { name: 'x' }, body: 'Body' });
  assert.match(parseSubagent('---\nname: [x\n---\nBody').problem ?? '', /not YAML/);
  assert.equal(parseSubagent('---\nname: [x\n---\nBody').body, 'Body');
  assert.match(parseSubagent('---\n- a\n---\nBody').problem ?? '', /not a map/);
});

test('subagent: a library agent named by its file runs with the file as its instructions and the json Claudestrator reads', async () => {
  const lib = tmp('cs-sub-lib-');
  write(path.join(lib, 'library.yaml'), 'agents:\n  prowl-reviewer: { file: ./agents/prowl-reviewer.md, output: verdict, effort: high }\n');
  write(path.join(lib, 'agents', 'prowl-reviewer.md'), REVIEWER_MD);
  const ws = workspace(`libraries: [${lib}]\n`);
  const r = passed(await config.loadConfig({ workspace: ws }));
  const a = r.config.agents['prowl-reviewer']!;
  assert.equal(a.description, 'Reviews a pull request for correctness.');
  assert.equal(a.model, 'opus');
  assert.equal(a.effort, 'high');
  assert.deepEqual(a.tools, ['Read', 'Grep', 'Glob']);
  assert.match(a.instructions, /^You review a pull request with fresh eyes\./);
  assert.doesNotMatch(a.instructions, /^---|tools: Read/m, 'the frontmatter is no instructions');
  assert.match(a.instructions, /"status": "approved\|changes_requested"/, 'it is told the json of a verdict');
  assert.ok(r.config.sources.includes(path.join(lib, 'agents', 'prowl-reviewer.md')), 'no agent may write the file');
});

test('subagent: what the config sets wins over the frontmatter, and instructions next to the file add to it', async () => {
  const ws = workspace(
    "agents:\n  prowl-reviewer:\n    file: ../.claude/agents/prowl-reviewer.md\n    output: verdict\n    model: sonnet\n    description: Mine.\n    instructions: { mode: append, text: 'Watch the money code.' }\n",
    { '.claude/agents/prowl-reviewer.md': REVIEWER_MD }
  );
  const a = passed(await config.loadConfig({ workspace: ws })).config.agents['prowl-reviewer']!;
  assert.equal(a.model, 'sonnet');
  assert.equal(a.description, 'Mine.');
  assert.match(a.instructions, /fresh eyes\.\n\nWatch the money code\./);
  assert.deepEqual(a.instructionSources.map((s) => s.mode), ['replace', 'append']);
});

test('subagent: an agent that extends another and names a file starts from the file, not from its base', async () => {
  const ws = workspace('agents:\n  my-reviewer: { extends: reviewer, file: ./agents/r.md }\n', { '.claudestrator/agents/r.md': '---\ndescription: Mine.\n---\nOnly this.\n' });
  const a = passed(await config.loadConfig({ workspace: ws })).config.agents['my-reviewer']!;
  assert.equal(a.output, 'verdict');
  assert.equal(a.description, 'Mine.');
  assert.match(a.instructions, /^Only this\./);
  assert.doesNotMatch(a.instructions, /combined diff/);
});

test('subagent: instructions that would replace the file, and a file named elsewhere than its name, are said', async () => {
  assert.match(validateConfigLayer({ agents: { x: { file: './x.md', instructions: 'Other.' } } }).join('\n'), /must add to it/);
  assert.match(validateConfigLayer({ agents: { x: { file: './x.md', instructions: { file: './y.md' } } } }).join('\n'), /must add to it/);
  assert.deepEqual(validateConfigLayer({ agents: { x: { file: './x.md', instructions: { mode: 'prepend', text: 'First.' } } } }), []);

  const ws = workspace('agents:\n  other-name: { file: ./agents/r.md, output: verdict }\n', { '.claudestrator/agents/r.md': REVIEWER_MD });
  const r = passed(await config.loadConfig({ workspace: ws }));
  assert.ok(r.warnings.some((w) => w.code === 'subagent_name' && w.agent === 'other-name'), JSON.stringify(r.warnings));
});

test("subagent: a project's agent may not name a file outside the workspace, and a missing one is said", async () => {
  const outside = tmp('cs-sub-out-');
  write(path.join(outside, 'r.md'), REVIEWER_MD);
  const ws = workspace(`agents:\n  r: { file: ${path.join(outside, 'r.md')}, output: verdict }\npipeline: [planner, developer, r]\n`);
  const r = await config.loadConfig({ workspace: ws });
  assert.equal(r.ok, false);
  assert.match(JSON.stringify(r), /outside the workspace/);

  const gone = workspace('agents:\n  r: { file: ./agents/gone.md, output: verdict, description: Gone. }\npipeline: [planner, developer, r]\n');
  assert.match(JSON.stringify(await config.loadConfig({ workspace: gone })), /cannot read instructions for \\"r\\"/);
});

test("subagent: Instructions on the Agents page opens the project agent's file, and its config stays as it is", async () => {
  const yaml = 'agents:\n  r: { file: ../.claude/agents/r.md, output: verdict }\n';
  const ws = workspace(yaml, { '.claude/agents/r.md': REVIEWER_MD });
  const file = await config.ensureInstructionsFile({ workspace: ws, agentName: 'r' });
  assert.equal(file, path.join(ws, '.claude', 'agents', 'r.md'));
  assert.equal(fs.readFileSync(config.projectConfigFile(ws), 'utf8'), yaml);
});

test("subagent: a move to a library takes the agent's file into the library's agents/, and the project's copy stays", async () => {
  const ws = workspace('agents:\n  r: { file: ../.claude/agents/r.md, output: verdict }\npipeline: [planner, developer, reviewer, r]\n', { '.claude/agents/r.md': REVIEWER_MD });
  const lib = tmp('cs-sub-lib-');
  await libraries.addLibrary({ source: lib, scope: 'project', create: true, workspace: ws });
  await libraries.moveToLibrary({ workspace: ws, library: path.join(lib, 'library.yaml'), agents: ['r'] });
  assert.equal(fs.readFileSync(path.join(lib, 'agents', 'r.md'), 'utf8'), REVIEWER_MD);
  assert.match(fs.readFileSync(path.join(lib, 'library.yaml'), 'utf8'), /file: \.\/agents\/r\.md/);
  assert.ok(fs.existsSync(path.join(ws, '.claude', 'agents', 'r.md')), 'Claude Code may still use it');
  const a = passed(await config.loadConfig({ workspace: ws })).config.agents.r!;
  assert.match(a.instructions, /^You review a pull request/);
});
