// Editing config.yaml in place, as the dashboard's switches and pages do: comments and formatting stay, a result that does not validate is refused.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { AsyncLocalStorage } from 'async_hooks';
import { isDeepStrictEqual } from 'util';
import { validateConfigLayer, validateAgentPatch, SCENARIO_OUTPUT, JIRA_KEY, BRANCH_PATTERN } from './protocol';
import { resolveLayout } from './state';
import { commonLines, lineDiff, type DiffLine } from './lines';
import { listSnapshots, readSnapshot, snapshotBefore } from './snapshots';
import type { ConfigSnapshot } from './wire';
import { signature, writeAtomic } from './files';
import type { Diagnostic, Effort, GroupType, Output, ScenarioStep } from './types';
import { flattenSteps, nestSteps } from './steps';
import type { AgentStepLayer, FlatStep } from './steps';
import type { AgentLayer, ConfigLayer, CustomScenarioLayer, GroupLayer, InstructionLayer, IntakeLayer, RepoLayer } from './config-types';
import { CONFIG_DIR, CONFIG_FILE, PROMPTS_DIR, clone, defined, projectConfigFile, readBounded, readIfThere, userConfigFile, within } from './config-util';
import { BUILTIN, builtinScenarioIds } from './config-builtin';
import { expandHome, loadLayers, mergeLayers, readProjectLayer } from './config-layers';
import { loadConfig, projectInstructionsProblem, resolveConfig } from './config-resolve';
import { approveEdit, approveProjectConfig, writtenLoosenings } from './config-approval';
import { isRecord } from './narrow';

/**
 * In a change `withConfigRollback` runs: the files it edits or writes, each with the text it last wrote there
 * (`undefined`: it set out to edit the file and wrote nothing). Its rollback restores only a file that still holds that.
 */
const changeWrites = new AsyncLocalStorage<Map<string, string | undefined>>();

/** Writes a file whole (`writeAtomic`) and notes it for the change that runs, if one does. */
async function writeMaking(file: string, text: string): Promise<void> {
  await writeAtomic(file, text);
  const wrote = changeWrites.getStore();
  if (wrote) wrote.set(path.resolve(file), text);
}

/** Whether the edit running now was started inside another one (an agent added with its scenario set). */
const inEdit = new AsyncLocalStorage<true>();
let edits: Promise<unknown> = Promise.resolve();

/**
 * Config edits run one at a time, each reading the files as the one before left them: two quick clicks never write
 * over each other, and a rollback never undoes another edit. An edit inside one that runs runs at once.
 */
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  if (inEdit.getStore()) return fn();
  const run = edits.then(() => inEdit.run(true, fn));
  edits = run.catch(() => undefined);
  return run;
}

/** The project layer for a change that builds on it; a file with errors stops the change, saying them. */
async function validProjectLayer(workspace: string): Promise<ConfigLayer> {
  const { layer, issues } = await readProjectLayer(workspace);
  if (!layer) throw new Error(`${CONFIG_DIR}/${CONFIG_FILE} has errors; fix them first: ${issues.join('; ')}`);
  return layer;
}

/**
 * Edits the project layer in place, keeping comments and formatting, and refuses a result
 * that no longer validates. Returns the file path.
 */
function editProjectConfig(workspace: string, mutate: (doc: YAML.Document) => unknown, { home }: { home?: string | undefined } = {}): Promise<string> {
  // The file before and after, read in the same turn as the edit: another edit's writes are not taken for this one's.
  return serialized(async () => {
    const before = await writtenLoosenings({ workspace, home });
    const file = await editYamlFile(projectConfigFile(workspace), mutate, { validate: validateConfigLayer, what: `${CONFIG_DIR}/${CONFIG_FILE}`, snapshots: await projectSnapshotsDir({ workspace, home }) });
    await approveEdit({ workspace, before, home });
    return file;
  });
}

/** Where earlier versions of the project's config.yaml are kept: with the task state, never in a commit. */
const projectSnapshotsDir = async ({ workspace, home }: { workspace: string; home?: string | undefined }): Promise<string> => (await resolveLayout({ workspace, home })).snapshots;
/** And of your own config.yaml, next to it. */
const userSnapshotsDir = (home: string = os.homedir()): string => path.join(home, CONFIG_DIR, 'config-snapshots');

/**
 * Edits a YAML file in place, keeping comments and formatting, and refuses a result `validate` finds problems in.
 * The project config, the user config and library files are all edited this way. Returns the file. With `snapshots`,
 * the file as it was is kept there first (snapshots.ts); a snapshot that cannot be written does not stop the edit.
 */
function editYamlFile(file: string, mutate: (doc: YAML.Document) => unknown, { validate, what, snapshots }: { validate: (raw: unknown) => string[]; what: string; snapshots?: string | undefined }): Promise<string> {
  return serialized(async () => {
    const wrote = changeWrites.getStore();
    if (wrote && !wrote.has(path.resolve(file))) wrote.set(path.resolve(file), undefined);
    const read = await signature(file);
    const text = await readIfThere(file);
    const doc = YAML.parseDocument(text ?? '');
    if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0]!.message}`);
    if (doc.contents === null) doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
    mutate(doc);
    // An agent left with no fields changes nothing; a repo with none is still a repo (`api: {}`: at ./api, base main).
    pruneEmpty(doc, ['agents']);
    const issues = validate(doc.toJS() ?? {});
    if (issues.length) throw new Error(`the change would make ${what} invalid: ${issues.join('; ')}`);
    const out = text === null ? doc.toString(YAML_OUT) : inOwnFormatting(text, doc);
    if (out === text) return file;
    // Edits of this window take turns (serialized); another window or the CLI may have written it meanwhile.
    if ((await signature(file)) !== read) throw new Error(`${file} changed while it was being edited (in another window?); nothing was written, try again`);
    if (snapshots) await snapshotBefore({ file, dir: snapshots, now: new Date() }).catch(() => null);
    await writeMaking(file, out);
    return file;
  });
}

interface SnapshotOf {
  workspace: string;
  home?: string | undefined;
  scope: 'project' | 'user';
}

/** A config.yaml and the folder of its snapshots. */
const snapshotPlace = async ({ workspace, home, scope }: SnapshotOf): Promise<{ file: string; dir: string }> =>
  scope === 'project' ? { file: projectConfigFile(workspace), dir: await projectSnapshotsDir({ workspace, home }) } : { file: userConfigFile(home), dir: userSnapshotsDir(home) };

/** The earlier versions of the project's config and of yours, newest first. */
async function configSnapshots({ workspace, home }: Omit<SnapshotOf, 'scope'>): Promise<{ project: ConfigSnapshot[]; user: ConfigSnapshot[] }> {
  const [project, user] = await Promise.all([listSnapshots(await projectSnapshotsDir({ workspace, home })), listSnapshots(userSnapshotsDir(home))]);
  return { project, user };
}

/** What restoring a snapshot would change in the config as it is now: its lines out, the snapshot's in. */
async function configSnapshotDiff({ name, ...of }: SnapshotOf & { name: string }): Promise<DiffLine[]> {
  const { file, dir } = await snapshotPlace(of);
  return lineDiff({ before: (await readIfThere(file)) ?? '', after: await readSnapshot(dir, name) });
}

/**
 * Puts an earlier version of a config.yaml back, whole, once it validates: the config as it is now is kept as a
 * snapshot first, so the restore can be undone the same way.
 */
function restoreConfigSnapshot({ name, ...of }: SnapshotOf & { name: string }): Promise<string> {
  return serialized(async () => {
    const { file, dir } = await snapshotPlace(of);
    const text = await readSnapshot(dir, name);
    const doc = YAML.parseDocument(text);
    if (doc.errors.length) throw new Error(`${name}: ${doc.errors[0]!.message}`);
    const issues = validateConfigLayer(doc.toJS() ?? {});
    if (issues.length) throw new Error(`${name} is not a valid config any more: ${issues.join('; ')}`);
    if ((await readIfThere(file)) === text) return file;
    await snapshotBefore({ file, dir, now: new Date(), everyMs: 0 });
    await writeMaking(file, text);
    return file;
  });
}

/** How the yaml library writes a document: a long line (a command, a role) stays one line, never folded at 80 columns. */
const YAML_OUT: YAML.ToStringOptions = { lineWidth: 0 };

/**
 * The edited document as the file had it, but for the lines the edit changed. The yaml library writes a document its
 * own way (`[ a, b ]` for `[a, b]`, one space before a comment, lists indented under their key, folded text joined), so
 * the lines the edit did not change are taken from the file as it is. When that merge does not mean exactly what the
 * edit does, the library's text is written.
 */
function inOwnFormatting(original: string, doc: YAML.Document): string {
  const after = doc.toString(YAML_OUT);
  const merged = keepUnchangedLines({ original, before: YAML.parseDocument(original).toString(YAML_OUT), after });
  if (merged === null) return after;
  const check = YAML.parseDocument(merged);
  return check.errors.length === 0 && isDeepStrictEqual(check.toJS(), YAML.parse(after)) ? merged : after;
}

/** A line as far as its meaning goes: its indentation, then its text with any run of spaces as one, `[ a ]` as `[a]`. */
const spacing = (line: string): string => {
  const body = line.trimStart();
  return line.slice(0, line.length - body.length) + body.trimEnd().replace(/\s+/g, ' ').replace(/([[{]) /g, '$1').replace(/ ([\]}])/g, '$1');
};

interface KeepUnchangedLinesArgs {
  original: string;
  before: string;
  after: string;
}

/**
 * A three-way merge by lines. `before` is the library's text of `original`, `after` its text of the edited document.
 * The file's lines are paired with the library's lines that differ from them in spacing at most; a paired line, and the
 * lines between two pairs, are written as the file has them when the edit kept all their lines, else as `after` has
 * them. Null when the files are too long to compare line by line.
 */
function keepUnchangedLines({ original, before, after }: KeepUnchangedLinesArgs): string | null {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const o = original.split(eol);
  const a = before.split('\n');
  const b = after.split('\n');
  const oa = commonLines(o.map(spacing), a.map(spacing));
  const ab = commonLines(a, b);
  if (!oa || !ab) return null;
  // The file in stretches, each with the library's lines for it: a paired line, or the lines between two pairs.
  const stretches: { o: [number, number]; a: [number, number] }[] = [];
  let [po, pa] = [0, 0];
  for (const [io, ia] of oa) {
    if (po < io || pa < ia) stretches.push({ o: [po, io], a: [pa, ia] });
    stretches.push({ o: [io, io + 1], a: [ia, ia + 1] });
    [po, pa] = [io + 1, ia + 1];
  }
  if (po < o.length || pa < a.length) stretches.push({ o: [po, o.length], a: [pa, a.length] });

  const keptAt = new Map(ab);
  const out: string[] = [];
  let next = 0; // the first line of `after` not written yet
  for (const { o: [o0, o1], a: [a0, a1] } of stretches) {
    const kept = Array.from({ length: a1 - a0 }, (_, k) => keptAt.get(a0 + k)).filter((x): x is number => x !== undefined);
    const first = kept[0];
    const last = kept[kept.length - 1];
    if (first === undefined || last === undefined) {
      // No line of the library's: the file's own (a second blank line), kept. Or every line the edit removed or changed:
      // what it wrote instead comes with the next stretch it kept.
      if (a0 === a1) out.push(...o.slice(o0, o1));
    } else if (kept.length === a1 - a0 && last - first === kept.length - 1) {
      // Kept whole: what the edit added before it, then the file's lines.
      out.push(...b.slice(next, first), ...o.slice(o0, o1));
      next = last + 1;
    } else {
      out.push(...b.slice(next, last + 1));
      next = last + 1;
    }
  }
  out.push(...b.slice(next));
  return out.join(eol);
}

/** A YAML collection node as far as the pruning looks at it. */
interface YamlCollection {
  items?: { key: { value?: unknown }; value?: { items?: unknown[] } }[];
}

function pruneEmpty(doc: YAML.Document, at: string[]): void {
  const node = doc.getIn(at, true) as YamlCollection | undefined;
  if (!node || !node.items) return;
  for (const item of [...node.items]) {
    const v = item.value;
    if (v && v.items && v.items.length === 0) doc.deleteIn([...at, (item.key.value ?? item.key) as string]);
  }
}

const keyOf = (pair: YAML.Pair): string => String(YAML.isScalar(pair.key) ? pair.key.value : pair.key);

interface MergeNodeArgs {
  doc: YAML.Document;
  node: unknown;
  value: unknown;
}

/**
 * `value` written into the node that holds the old one, changing only what differs, so the comments in it and its
 * layout stay. A map keeps its keys' order and its flow or block style, and loses only the keys `value` lacks (or has
 * as `undefined`). A list keeps the items still in it; an item that changed where it stands (one check's command) is
 * edited in place, and a new map in it is written like most maps in it (`{ name: lint, cmd: … }`). A scalar keeps
 * its quotes and comment. A node of another kind is replaced, keeping the comments on it. Returns the node to use.
 */
function mergeNode({ doc, node, value }: MergeNodeArgs): unknown {
  if (YAML.isMap(node) && isRecord(value)) {
    const want = new Map(Object.entries(value).filter(([, v]) => v !== undefined));
    node.items = node.items.filter((pair) => want.has(keyOf(pair)));
    for (const [key, v] of want) {
      const pair = node.items.find((p) => keyOf(p) === key);
      if (pair) pair.value = mergeNode({ doc, node: pair.value, value: v });
      else node.set(key, doc.createNode(v));
    }
    return node;
  }
  if (YAML.isSeq(node) && Array.isArray(value)) {
    const items = [...node.items];
    const old: unknown[] = items.map((item) => (YAML.isNode(item) ? item.toJS(doc) : item));
    if (isDeepStrictEqual(old, value)) return node;
    const taken = new Set<number>();
    const same = value.map((v) => {
      const i = old.findIndex((o, k) => !taken.has(k) && isDeepStrictEqual(o, v));
      if (i !== -1) taken.add(i);
      return i;
    });
    const maps = items.filter((x) => YAML.isMap(x));
    const flow = maps.filter((x) => x.flow === true).length * 2 > maps.length;
    node.items = value.map((v, n) => {
      const i = same[n] ?? -1;
      if (i !== -1) return items[i];
      const here = n < items.length && !taken.has(n) ? items[n] : undefined;
      taken.add(n);
      const item = mergeNode({ doc, node: here, value: v });
      if (YAML.isMap(item) && !items.includes(item)) item.flow = flow;
      return item;
    });
    return node;
  }
  if (YAML.isScalar(node) && (value === null || typeof value !== 'object')) {
    node.value = value;
    return node;
  }
  const fresh = doc.createNode(value);
  if (YAML.isNode(node)) {
    if (node.commentBefore) fresh.commentBefore = node.commentBefore;
    if (node.comment) fresh.comment = node.comment;
  }
  return fresh;
}

interface WriteInArgs {
  doc: YAML.Document;
  at: readonly string[];
  value: unknown;
}

/** Writes `value` at `at` into what the file has there (`mergeNode`); `undefined` removes it. */
function writeIn({ doc, at, value }: WriteInArgs): void {
  if (value === undefined) {
    if (doc.hasIn(at)) doc.deleteIn(at);
    return;
  }
  const node = doc.getIn(at, true);
  const next = node === undefined ? doc.createNode(value) : mergeNode({ doc, node, value });
  if (next !== node) doc.setIn(at, next);
}

interface WriteNamesArgs {
  doc: YAML.Document;
  at: readonly string[];
  names: string[];
}

/** Writes a list of names at `at`: into the list there, or as a new one on one line (`[planner, developer]`). */
function writeNames({ doc, at, names }: WriteNamesArgs): void {
  if (YAML.isSeq(doc.getIn(at, true))) return writeIn({ doc, at, value: names });
  const node = doc.createNode(names);
  node.flow = true;
  doc.setIn(at, node);
}

interface RenameInArgs {
  doc: YAML.Document;
  at: readonly string[];
  from: string;
  to: string;
}

/**
 * Renames the entry `from` of the map at `at` to `to` where it stands, with the comments on it. A name that is taken is
 * refused: what is written next would replace the entry that has it.
 */
function renameIn({ doc, at, from, to }: RenameInArgs): void {
  const map = doc.getIn(at, true);
  if (!YAML.isMap(map)) return;
  if (map.items.some((p) => keyOf(p) === to)) throw new Error(`${[...at, to].join('.')} is there already, so ${from} cannot take its name; pick another one`);
  const pair = map.items.find((p) => keyOf(p) === from);
  if (!pair) return;
  if (YAML.isScalar(pair.key)) pair.key.value = to;
  else pair.key = doc.createNode(to);
}

interface UpdateAgentConfigArgs {
  workspace: string;
  agent: string;
  patch: Record<string, unknown>;
}

/** The fields an agent's patch sets, once they validate; the ones it removes are left out. */
function setFields(patch: Record<string, unknown>): AgentLayer {
  const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== null));
  const issues = validateAgentPatch(set);
  if (issues.length) throw new Error(`invalid agent change: ${issues.join('; ')}`);
  return set as AgentLayer;
}

/** The fields of an agent that decide what it may run, reach and write. */
type AgentPowers = Pick<AgentLayer, 'sandbox' | 'tools' | 'writable' | 'mcp' | 'mcpServers'>;

interface AgentGainsArgs extends UpdateAgentConfigArgs {
  home?: string | undefined;
  /** The agent as it runs today; none when the config does not resolve, or has no such agent. */
  now: AgentPowers | undefined;
}

/**
 * What a patch of an agent (`updateAgentConfig`) lets it do that it may not do today, in lines to ask you about: no
 * sandbox, more tools, folders or MCP servers. A field it removes counts as what the layers under the project say.
 */
async function agentGains({ workspace, home, agent, patch, now }: AgentGainsArgs): Promise<string[]> {
  const set = setFields(patch);
  const { layers } = await loadLayers({ workspace, ...(home && { home }) });
  const file = projectConfigFile(workspace);
  const project = layers.find((l) => l.name === 'project') ?? { name: 'project', baseDir: path.dirname(file), config: {}, file };
  const kept = Object.fromEntries(Object.entries(project.config.agents?.[agent] ?? {}).filter(([key]) => !(key in patch)));
  const patched = [...layers.filter((l) => l !== project), { ...project, config: { ...project.config, agents: { ...project.config.agents, [agent]: { ...kept, ...set } } } }];
  // A subagent file names tools too, for an agent whose config names none.
  const files = [...mergeLayers(patched).agents.values()].flatMap((d) => d.ops.flatMap((op) => (op.file !== undefined ? [op.file] : [])));
  const texts = new Map(await Promise.all(files.map(async (f): Promise<[string, string]> => [f, await readBounded(f).catch(() => '')])));
  const r = resolveConfig(patched, { readFile: (f) => texts.get(f) ?? '' });
  const next: AgentPowers = (r.ok && r.config.agents[agent]) || set;

  const added = (after: readonly string[] | undefined, before: readonly string[] | undefined): string[] => (after ?? []).filter((x) => !(before ?? []).includes(x));
  const tools = 'tools' in patch ? added(next.tools, now?.tools) : [];
  const folders = 'writable' in patch ? added(next.writable, now?.writable) : [];
  // Without a list of its own an agent sees every server; with `mcp: false`, none.
  const serversOf = (a: AgentPowers): readonly string[] | 'every' => (a.mcp === false ? [] : a.mcpServers ?? 'every');
  const [after, before] = [serversOf(next), now ? serversOf(now) : []];
  const servers = 'mcpServers' in patch && before !== 'every' ? (after === 'every' ? ['every MCP server you have'] : added(after, before)) : [];
  return [
    ...('sandbox' in patch && next.sandbox === false && now?.sandbox !== false ? ['Its commands run outside the sandbox'] : []),
    ...(tools.length ? [`Tools: ${tools.join(', ')}`] : []),
    ...(folders.length ? [`Folders it may write: ${folders.join(', ')}`] : []),
    ...(servers.length ? [`MCP servers: ${servers.join(', ')}`] : []),
  ];
}

/** Sets (or, with `undefined`/null, removes) fields of one agent in the project config. */
async function updateAgentConfig({ workspace, agent, patch }: UpdateAgentConfigArgs): Promise<string> {
  setFields(patch);
  return editProjectConfig(workspace, (doc) => {
    for (const [key, value] of Object.entries(patch)) {
      // An agent the project's config does not change yet has nothing to remove.
      if (value === undefined || value === null) {
        if (doc.hasIn(['agents', agent, key])) doc.deleteIn(['agents', agent, key]);
      } else writeIn({ doc, at: ['agents', agent, key], value });
    }
    // Back to the definition below it: no `planner: {}` or `agents: {}` left behind.
    for (const at of [['agents', agent], ['agents']]) {
      const node = doc.getIn(at, true) as YamlCollection | undefined;
      if (node && node.items && node.items.length === 0) doc.deleteIn(at);
    }
  });
}

interface SetAgentLayerArgs {
  workspace: string;
  agent: string;
  layer: AgentLayer;
}

/** Replaces everything the project layer says about an agent with `layer` (a backup restores agents this way). */
async function setAgentLayer({ workspace, agent, layer }: SetAgentLayerArgs): Promise<string> {
  return editProjectConfig(workspace, (doc) => writeIn({ doc, at: ['agents', agent], value: defined(layer) }));
}

/** Removes everything the project layer says about an agent: back to the user/built-in definition. */
async function resetAgentConfig(workspace: string, agent: string): Promise<string> {
  return editProjectConfig(workspace, (doc) => doc.deleteIn(['agents', agent]));
}

interface SetScenarioArgs {
  workspace: string;
  scenario: string;
  agents: string[];
}

async function setScenario({ workspace, scenario, agents }: SetScenarioArgs): Promise<string> {
  return editProjectConfig(workspace, (doc) => writeNames({ doc, at: ['scenarios', scenario], names: agents }));
}

interface SetCustomScenarioArgs {
  workspace: string;
  id: string;
  def: { label: string; description?: string | undefined; agents: ScenarioStep[]; intake?: IntakeLayer | undefined };
  oldId?: string | undefined;
}

/**
 * Writes a custom scenario: `{ label, description?, agents: [{ name, model?, effort?, instructions?, instructionsFile? }] }`.
 * A step without its own model, effort or instructions is written as the bare agent name. `oldId` renames it.
 */
async function setCustomScenario({ workspace, id, def, oldId }: SetCustomScenarioArgs): Promise<string> {
  const agents = nestSteps(
    def.agents.map((st): FlatStep => {
      const instructions = stepInstructionsLayer(workspace, st);
      const step: AgentStepLayer = st.model || st.effort || instructions ? { agent: st.name, ...(st.model && { model: st.model }), ...(st.effort && { effort: st.effort }), ...(instructions && { instructions }) } : st.name;
      return { step, ...(st.parallel !== undefined && { parallel: st.parallel }), ...(st.when && { when: st.when }), ...(st.loop && { loop: st.loop }), ...(st.approve && { approve: st.approve }) };
    })
  );
  return editProjectConfig(workspace, (doc) => {
    if (oldId && oldId !== id) renameIn({ doc, at: ['scenarios'], from: oldId, to: id });
    const intake = def.intake && (def.intake.model || def.intake.effort) ? def.intake : undefined;
    writeIn({ doc, at: ['scenarios', id], value: { label: def.label, description: def.description || undefined, agents, intake } });
  });
}

/**
 * How config.yaml names a step's instructions: the file they are kept in when it is in this project's config folder,
 * else the text itself (a library's file, which the project's config may not name).
 */
function stepInstructionsLayer(workspace: string, st: ScenarioStep): string | { file: string } | undefined {
  if (st.instructionsFile && within(path.resolve(st.instructionsFile), path.join(workspace, CONFIG_DIR))) return { file: `./${configRelative(workspace, st.instructionsFile)}` };
  const text = (st.instructions ?? '').trim();
  return text || undefined;
}

/** A custom scenario is deleted; a built-in one is switched off with `false` so a lower layer cannot bring it back. */
async function removeScenario(workspace: string, id: string): Promise<string> {
  return editProjectConfig(workspace, (doc) => {
    if (builtinScenarioIds().includes(id)) doc.setIn(['scenarios', id], false);
    else doc.deleteIn(['scenarios', id]);
    const node = doc.getIn(['scenarios'], true) as YamlCollection | undefined;
    if (node && node.items && node.items.length === 0) doc.deleteIn(['scenarios']);
  });
}

/**
 * Brings a removed built-in scenario back. When the layers under the project (built in, libraries, your config)
 * still have it, the project's `false` goes and theirs counts again, yours (`readiness: [verifier, my-verifier]`)
 * included. When they removed it too, the project gets the built-in one.
 */
async function restoreScenario(workspace: string, id: string, { home }: { home?: string | undefined } = {}): Promise<string> {
  const { layers } = await loadLayers({ workspace, ...(home && { home }) });
  const under = mergeLayers(layers.filter((l) => l.name !== 'project')).scenarios[id];
  const builtin = BUILTIN.scenarios[id];
  if (builtin && !Array.isArray(builtin)) {
    if (!under || under.value === false) return editProjectConfig(workspace, (doc) => writeIn({ doc, at: ['scenarios', id], value: clone(builtin) }));
  } else if (!under || !Array.isArray(under.value)) return setScenario({ workspace, scenario: id, agents: builtin || [] });
  return editProjectConfig(workspace, (doc) => {
    writeIn({ doc, at: ['scenarios', id], value: undefined });
    const left = doc.getIn(['scenarios'], true);
    if (YAML.isMap(left) && left.items.length === 0) doc.deleteIn(['scenarios']);
  });
}

async function setPipeline(workspace: string, pipeline: string[]): Promise<string> {
  return editProjectConfig(workspace, (doc) => writeNames({ doc, at: ['pipeline'], names: pipeline }));
}

interface SetProjectValueArgs {
  workspace: string;
  keyPath: string[];
  value: unknown;
}

/** Sets any top-level path (e.g. ['limits', 'reviewRounds']); `undefined` removes it. */
async function setProjectValue({ workspace, keyPath, value }: SetProjectValueArgs): Promise<string> {
  return editProjectConfig(workspace, (doc) => {
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0 && keyPath[0] !== 'pipeline')) doc.deleteIn(keyPath);
    else writeIn({ doc, at: keyPath, value });
    // Drop parents left empty, e.g. `limits: {}`.
    for (let i = keyPath.length - 1; i > 0; i--) {
      const parent = doc.getIn(keyPath.slice(0, i), true) as YamlCollection | undefined;
      if (parent && parent.items && parent.items.length === 0) doc.deleteIn(keyPath.slice(0, i));
    }
  });
}

interface SetRepoArgs {
  workspace: string;
  name: string;
  layer: RepoLayer | undefined;
  oldName?: string | undefined;
}

/** Writes a repo's entry as the Repos page has it; what the page does not edit (`forge`, the services, the worktree's `copy`) stays as written. */
async function setRepo({ workspace, name, layer, oldName }: SetRepoArgs): Promise<string> {
  return editProjectConfig(workspace, (doc) => {
    const forge = doc.getIn(['repos', oldName || name, 'forge']);
    // What the Repos page does not edit stays as the file has it: the forge, and the services.
    const servicesNode = doc.getIn(['repos', oldName || name, 'services'], true);
    const worktreeNode = doc.getIn(['repos', oldName || name, 'worktree'], true);
    const worktree = { ...(YAML.isNode(worktreeNode) ? (worktreeNode.toJSON() as RepoLayer['worktree']) : undefined), ...layer?.worktree };
    if (!worktree.setup?.length) delete worktree.setup;
    const services = YAML.isNode(servicesNode) ? (servicesNode.toJSON() as RepoLayer['services']) : undefined;
    if (oldName && oldName !== name) renameIn({ doc, at: ['repos'], from: oldName, to: name });
    const kept = layer && { ...layer, ...(!layer.forge && (forge === 'github' || forge === 'gitlab') && { forge }), ...(!layer.services && services && { services }), worktree: Object.keys(worktree).length ? worktree : undefined };
    writeIn({ doc, at: ['repos', name], value: kept });
  });
}

interface CreateProjectConfigArgs {
  workspace: string;
  layer: ConfigLayer;
  header?: string | undefined;
}

/** Writes a fresh project config (setup wizard). Refuses to overwrite an existing one. */
function createProjectConfig({ workspace, layer, header }: CreateProjectConfigArgs): Promise<string> {
  return serialized(async () => {
    const file = projectConfigFile(workspace);
    if ((await readIfThere(file)) !== null) throw new Error(`${CONFIG_DIR}/${CONFIG_FILE} already exists`);
    const issues = validateConfigLayer(layer);
    if (issues.length) throw new Error(issues.join('; '));
    const doc = new YAML.Document(layer);
    if (header) doc.commentBefore = header;
    await writeMaking(file, doc.toString(YAML_OUT));
    // You made it: whatever it says is approved.
    await approveProjectConfig({ workspace });
    return file;
  });
}

interface EnsureInstructionsFileArgs {
  workspace: string;
  agentName: string;
  resolved?: { instructions?: string } | null | undefined;
}

/**
 * Points an agent at its own instructions file (`.claudestrator/prompts/<name>.md`), seeding it with what
 * the agent resolves to today, so editing that file changes the agent. Returns the file.
 */
function ensureInstructionsFile({ workspace, agentName, resolved }: EnsureInstructionsFileArgs): Promise<string> {
  return serialized(async () => {
    const rel = `./${PROMPTS_DIR}/${agentName}.md`;
    const file = path.join(workspace, CONFIG_DIR, PROMPTS_DIR, `${agentName}.md`);
    const current = await validProjectLayer(workspace);
    const agent = current.agents && current.agents[agentName];
    // A subagent file is the agent's instructions: editing it is editing the agent, for Claude Code too.
    if (agent && agent.file !== undefined && agent.instructions === undefined) return path.resolve(path.join(workspace, CONFIG_DIR), expandHome(agent.file));
    const own = agent && agent.instructions;
    const seed = `${(resolved && resolved.instructions) || ''}\n`;
    if (own && typeof own === 'object' && own.file) {
      const existing = path.resolve(path.join(workspace, CONFIG_DIR), own.file);
      if ((await readIfThere(existing)) === null) {
        // A missing file is created only in the config folder: a path in a config someone else wrote may lead anywhere.
        const dir = path.join(workspace, CONFIG_DIR);
        if (!existing.startsWith(dir + path.sep)) throw new Error(`${own.file} does not exist, and it is outside ${CONFIG_DIR}/; create it yourself, or point "${agentName}" at a file in ${CONFIG_DIR}/`);
        await writeMaking(existing, seed);
      }
      return existing;
    }
    if ((await readIfThere(file)) === null) await writeMaking(file, seed);
    await updateAgentConfig({ workspace, agent: agentName, patch: { instructions: { mode: 'replace', file: rel } } });
    return file;
  });
}

/**
 * A custom scenario of this project's config, with its steps' instruction files read into their text: what it reads
 * the same wherever it goes (a backup, a library), whose folder its relative paths would not fit. A file that cannot
 * be read, or that a project's config may not name (a credential, a file outside the workspace), stays named, and the
 * config that gets it says so.
 */
async function withStepTexts(entry: CustomScenarioLayer, where: { workspace: string; home?: string | undefined }): Promise<CustomScenarioLayer> {
  const dir = path.join(where.workspace, CONFIG_DIR);
  const flat = await Promise.all(
    flattenSteps(entry.agents).map(async (f): Promise<FlatStep> => {
      const st = f.step;
      if (typeof st === 'string' || !st.instructions || typeof st.instructions === 'string') return f;
      const file = path.resolve(dir, st.instructions.file);
      const text = (await projectInstructionsProblem(file, where)) ? null : await readIfThere(file).catch(() => null);
      // Not there: it stays named, and the config that gets it says so.
      if (text === null) return f;
      // An empty file adds nothing: the step goes without instructions.
      const { instructions: _file, ...rest } = st;
      return { ...f, step: text.trim() ? { ...rest, instructions: text.trim() } : rest };
    })
  );
  return { ...entry, agents: nestSteps(flat) };
}

/**
 * Points a step of a custom scenario at its own instructions file (`.claudestrator/prompts/<scenario>/<agent>.md`),
 * seeded with the step's text, so editing that file changes what the agent does in that scenario. A step that already
 * keeps them in the project's config folder keeps its file. Returns the file.
 */
async function ensureStepInstructionsFile({ workspace, home, scenario, agent }: { workspace: string; home?: string | undefined; scenario: string; agent: string }): Promise<string> {
  const r = await loadConfig({ workspace, home });
  if (!r.ok) throw new Error(r.errors[0]!.message);
  const sc = r.config.custom[scenario];
  if (!sc) throw new Error(`There is no scenario "${scenario}"`);
  const step = sc.agents.find((st) => st.name === agent);
  if (!step) throw new Error(`The scenario "${sc.label}" has no step "${agent}"`);
  const dir = path.join(workspace, CONFIG_DIR);
  const seed = `${step.instructions ?? ''}\n`;
  if (step.instructionsFile && within(path.resolve(step.instructionsFile), dir)) {
    if ((await readIfThere(step.instructionsFile)) === null) await serialized(() => writeMaking(step.instructionsFile!, seed));
    return step.instructionsFile;
  }
  const file = path.join(dir, PROMPTS_DIR, scenario, `${agent}.md`);
  await withConfigRollback({ workspace, home }, async (remember) => {
    await remember(file);
    if ((await readIfThere(file)) === null) await writeMaking(file, seed);
    await setCustomScenario({ workspace, id: scenario, def: { label: sc.label, description: sc.description, intake: sc.intake, agents: sc.agents.map((st) => (st.name === agent ? { ...st, instructionsFile: file } : st)) } });
  });
  return file;
}

/** A path inside .claudestrator/, as config.yaml writes it: relative, with `/` (`./workspace.md` is `workspace.md`). */
function configRelative(workspace: string, file: string): string {
  return path.relative(path.join(workspace, CONFIG_DIR), file).split(path.sep).join('/');
}

/**
 * Runs `change` on the project and keeps it only if the config still resolves. Otherwise config.yaml, and every file
 * `change` named through `remember` before writing it, go back to what they were, and the problems are thrown: a config
 * that does not resolve would stop every task. `explain` picks the problems worth showing (all of them by default).
 * Only what this change wrote goes back: a config file another window (or the CLI) wrote meanwhile, an edit refused
 * because of that included, is left as that window wrote it.
 */
function withConfigRollback<T>({ workspace, home, explain }: { workspace: string; home?: string | undefined; explain?: (errors: Diagnostic[]) => Diagnostic[] }, change: (remember: (file: string) => Promise<void>) => T | Promise<T>): Promise<T> {
  return serialized(async () => {
    const saved = new Map<string, string | null>();
    // The files `change` said it writes; config.yaml is looked after even when it does not.
    const named = new Set<string>();
    const snapshot = async (file: string): Promise<void> => {
      if (!saved.has(file)) saved.set(file, await readIfThere(file));
    };
    const remember = async (file: string): Promise<void> => {
      named.add(path.resolve(file));
      await snapshot(file);
    };
    await snapshot(projectConfigFile(workspace));
    const wrote = changeWrites.getStore() ?? new Map<string, string | undefined>();
    try {
      const result = await changeWrites.run(wrote, () => change(remember));
      const after = await loadConfig({ workspace, home });
      if (!after.ok) {
        const shown = explain ? explain(after.errors) : after.errors;
        throw new Error((shown.length ? shown : after.errors).map((e) => e.message).join('; '));
      }
      return result;
    } catch (e) {
      for (const [file, content] of saved) {
        const now = await readIfThere(file);
        const key = path.resolve(file);
        // A file edited here goes back only if it holds what this change wrote; one written some other way, if `change`
        // named it (an instructions file it wrote or removed).
        if (now === content || (wrote.has(key) ? wrote.get(key) !== now : !named.has(key))) continue;
        if (content === null) await fs.promises.rm(file, { force: true });
        else await writeAtomic(file, content);
      }
      throw e;
    }
  });
}

interface IdFromLabelArgs {
  label: string;
  taken: Set<string>;
  fallback: string;
}

/** A new entry's id, made from its name: `Quick fix` → `quick-fix`, `-2` for a taken one, `fallback` for a name without Latin letters. */
function idFromLabel({ label, taken, fallback }: IdFromLabelArgs): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '') || fallback;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** Scenario ids nobody can take: the delivery pipeline, the composer's "pick for me", and the built-in scenarios. */
const RESERVED_SCENARIOS = ['deliver', 'auto', ...Object.keys(SCENARIO_OUTPUT), ...builtinScenarioIds()];

/**
 * Creates or changes a custom scenario. Without `id` a new one is named after its label (`Quick fix` → `quick-fix`,
 * `-2` for a taken one; a label without Latin letters gets `scenario`). Labels are unique, ignoring case. Returns the id.
 */
async function saveCustomScenario({ workspace, home, id, label, description, agents = [], intake }: { workspace: string; home?: string | undefined; id?: string | undefined; label?: string | undefined; description?: string | undefined; agents?: ScenarioStep[] | undefined; intake?: IntakeLayer | undefined }): Promise<string> {
  const r = await loadConfig({ workspace, home });
  const custom = r.ok ? r.config.custom : {};
  const clean = String(label || '').trim();
  if (!clean) throw new Error('Give the scenario a name');
  if (id && !custom[id]) throw new Error(`There is no scenario "${id}"`);
  if (Object.values(custom).some((sc) => sc.id !== id && sc.label.toLowerCase() === clean.toLowerCase())) throw new Error(`A scenario called "${clean}" already exists`);
  const finalId = id || idFromLabel({ label: clean, taken: new Set([...RESERVED_SCENARIOS, ...Object.keys(custom)]), fallback: 'scenario' });
  // Some mistakes (an unknown agent, code and report agents mixed) only show once the agents resolve.
  await withConfigRollback({ workspace, home, explain: (errors) => errors.filter((e) => e.message.includes(`"${finalId}"`)) }, () =>
    setCustomScenario({ workspace, id: finalId, def: { label: clean, description: description && description.trim(), agents, intake } })
  );
  return finalId;
}

const ENTRY_NAMES = { groups: 'group', instructions: 'instruction' } as const;
type EntrySection = keyof typeof ENTRY_NAMES;

interface SaveEntryArgs {
  workspace: string;
  section: EntrySection;
  existing: Record<string, { id: string; label: string }>;
  id: string | undefined;
  value: GroupLayer | InstructionLayer;
}

/**
 * Writes a group or an instruction to the project config. Without `id` a new one gets an id from its name; names are
 * unique within the section, ignoring case. Returns the id.
 */
async function saveEntry({ workspace, section, existing, id, value }: SaveEntryArgs): Promise<string> {
  const what = ENTRY_NAMES[section];
  if (!value.label) throw new Error(`Give the ${what} a name`);
  if (id && !existing[id]) throw new Error(`There is no ${what} "${id}"`);
  if (Object.values(existing).some((x) => x.id !== id && x.label.toLowerCase() === value.label.toLowerCase())) throw new Error(`A ${what} called "${value.label}" already exists`);
  const finalId = id || idFromLabel({ label: value.label, taken: new Set(Object.keys(existing)), fallback: what });
  await editProjectConfig(workspace, (doc) => writeIn({ doc, at: [section, finalId], value }));
  return finalId;
}

interface SaveGroupArgs {
  workspace: string;
  home?: string | undefined;
  id?: string | undefined;
  type: GroupType;
  label: string;
  jira?: string | undefined;
  instructions?: string | undefined;
  defaultInstructions?: string[] | undefined;
  baseBranch?: string | undefined;
  oneBranch?: boolean | undefined;
}

/**
 * Creates or changes a task group: an epic, a story or a plain group, with an optional Jira key (`cp-123` is written
 * `PROJ-123`), optional instructions for every task in it, and the instructions it ticks when picked. Returns its id.
 */
async function saveGroup({ workspace, home, id, type, label, jira, instructions, defaultInstructions = [], baseBranch, oneBranch = false }: SaveGroupArgs): Promise<string> {
  const r = await loadConfig({ workspace, home });
  const ticks = [...new Set(defaultInstructions)];
  const missing = ticks.filter((x) => !(r.ok && r.config.instructions[x]));
  if (missing.length) throw new Error(`There is no instruction ${missing.map((x) => `"${x}"`).join(', ')}`);
  const key = (jira || '').trim().toUpperCase();
  if (key && !JIRA_KEY.test(key)) throw new Error(`"${jira}" is not a Jira key (e.g. PROJ-123)`);
  const text = (instructions || '').trim();
  const base = (baseBranch || '').trim();
  if (base && !BRANCH_PATTERN.test(base)) throw new Error(`"${baseBranch}" is not a branch name (e.g. feat/checkout-revamp)`);
  const value: GroupLayer = { type, label: label.trim(), ...(key && { jira: key }), ...(text && { instructions: text }), ...(ticks.length && { defaultInstructions: ticks }), ...(base && { baseBranch: base }), ...(oneBranch && { oneBranch }) };
  return saveEntry({ workspace, section: 'groups', existing: r.ok ? r.config.groups : {}, id, value });
}

/** Creates or changes an instruction tasks can pick. Returns its id. */
async function saveInstruction({ workspace, home, id, label, text }: { workspace: string; home?: string | undefined; id?: string | undefined; label: string; text: string }): Promise<string> {
  const r = await loadConfig({ workspace, home });
  if (!text.trim()) throw new Error('Write the instruction');
  return saveEntry({ workspace, section: 'instructions', existing: r.ok ? r.config.instructions : {}, id, value: { label: label.trim(), text: text.trim() } });
}

interface RemoveEntryArgs {
  workspace: string;
  section: EntrySection;
  id: string;
}

/**
 * Deletes a group or an instruction from the project config; a deleted instruction is no longer ticked by the project's
 * groups. One only your user config has is not this project's to delete.
 */
async function removeEntry({ workspace, section, id }: RemoveEntryArgs): Promise<string> {
  const layer = await validProjectLayer(workspace);
  if (!(layer[section] || {})[id]) throw new Error(`The ${ENTRY_NAMES[section]} "${id}" is not in this project's config.yaml; it comes from ~/${CONFIG_DIR}/${CONFIG_FILE}`);
  return editProjectConfig(workspace, (doc) => {
    doc.deleteIn([section, id]);
    if (section === 'instructions') {
      for (const [gid, g] of Object.entries(layer.groups ?? {})) {
        const rest = (g.defaultInstructions ?? []).filter((x) => x !== id);
        if (rest.length === (g.defaultInstructions ?? []).length) continue;
        writeIn({ doc, at: ['groups', gid, 'defaultInstructions'], value: rest.length ? rest : undefined });
      }
    }
    const node = doc.getIn([section], true) as YamlCollection | undefined;
    if (node && node.items && node.items.length === 0) doc.deleteIn([section]);
  });
}

/**
 * Adds an agent of the project's own, with its instructions file under prompts/ (kept if it is there already). One
 * based on another (`base`) adds to that agent's instructions and runs right after it; one based on a readiness or
 * audit agent joins that report scenario. Returns the instructions file, for the user to write.
 */
async function addAgent({ workspace, home, name, base, description, output, model, effort, standalone = false }: { workspace: string; home?: string | undefined; name?: string | undefined; base?: string | undefined; description?: string | undefined; output?: Output | undefined; model?: string | undefined; effort?: Effort | undefined; standalone?: boolean | undefined }): Promise<string> {
  if (!name || !/^[a-z][a-z0-9-]*$/.test(name)) throw new Error('Use lowercase letters, digits and dashes, starting with a letter (e.g. security-reviewer)');
  const before = await loadConfig({ workspace, home });
  if (before.ok && before.config.agents[name]) throw new Error(`An agent called "${name}" already exists`);
  const file = path.join(workspace, CONFIG_DIR, PROMPTS_DIR, `${name}.md`);
  return withConfigRollback({ workspace, home }, async (remember) => {
    await remember(file);
    if ((await readIfThere(file)) === null) {
      await writeMaking(file, base ? `<!-- Added to the instructions of "${base}". Write what this agent should do differently or check in addition. -->\n\n` : `You are the ${name} stage.\n\nDescribe what this agent does, what it reads first and what its report must contain.\n`);
    }
    await updateAgentConfig({ workspace, agent: name, patch: {
          ...(base && { extends: base }),
          ...(description && { description }),
          ...(!base && { output: output || 'verdict' }),
          ...(model && { model }),
          ...(effort && { effort }),
          instructions: { mode: base ? 'append' : 'replace', file: `./${PROMPTS_DIR}/${name}.md` },
        } });
    // A scenario's diagram places the agent itself; anywhere else it joins the pipeline or report scenario of its kind.
    if (standalone) return file;
    const now = await loadConfig({ workspace, home });
    if (!now.ok) return file; // the rollback reports it
    const scenario = base ? Object.keys(now.config.scenarios).find((sc) => now.config.scenarios[sc]!.includes(base)) : Object.keys(SCENARIO_OUTPUT).find((sc) => SCENARIO_OUTPUT[sc] === output);
    if (scenario) await setScenario({ workspace, scenario, agents: [...now.config.scenarios[scenario]!, name] });
    else {
      const pipeline = [...now.config.pipeline];
      const at = base ? pipeline.indexOf(base) : -1;
      pipeline.splice(at === -1 ? pipeline.length : at + 1, 0, name);
      await setPipeline(workspace, pipeline);
    }
    return file;
  });
}

export type { EntrySection };
export { readProjectLayer, validProjectLayer, editProjectConfig, projectSnapshotsDir, userSnapshotsDir, editYamlFile, configSnapshots, configSnapshotDiff, restoreConfigSnapshot, writeIn, agentGains, updateAgentConfig, setAgentLayer, resetAgentConfig, setScenario, setCustomScenario, removeScenario, restoreScenario, setPipeline, setProjectValue, setRepo, createProjectConfig, ensureInstructionsFile, withStepTexts, ensureStepInstructionsFile, configRelative, withConfigRollback, RESERVED_SCENARIOS, saveCustomScenario, saveGroup, saveInstruction, removeEntry, addAgent };
