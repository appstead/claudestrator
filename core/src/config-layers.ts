// Loading the layers (built-in, libraries, your config, the project's) and merging them, a later one over an earlier.
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { validateConfigLayer, validateLibraryLayer } from './protocol';
import type { Diagnostic } from './types';
import type { ConfigLayer, Draft, Flags, InstructionOp, InstructionsInput, Layer, LibraryEntry, Merged } from './config-types';
import { clone, defined, missing, projectConfigFile, readBounded, readIfThere, userConfigFile } from './config-util';
import { builtinLayer } from './config-builtin';
import { lackingOf, withSettings } from './plugin';
import type { SettingValues } from './plugin';

/** A missing file is not an error: that layer simply does not exist. */
async function loadLayerFile(file: string, name: string): Promise<{ layer?: Layer; diagnostics: Diagnostic[] }> {
  let raw: ConfigLayer;
  try {
    raw = YAML.parse(await readBounded(file)) ?? {};
  } catch (e) {
    if (missing(e)) return { diagnostics: [] };
    return { diagnostics: [{ level: 'error', code: 'yaml_invalid', source: file, message: `${file}: ${(e as Error).message}` }] };
  }
  const issues = validateConfigLayer(raw);
  if (issues.length) return { diagnostics: issues.map((m) => ({ level: 'error', code: 'config_invalid', source: file, message: `${name} config: ${m}` })) };
  return { layer: { name, baseDir: path.dirname(file), config: raw, file }, diagnostics: [] };
}

/** The project's config.yaml as it is: parsed (`raw`, null when it does not parse), and the layer once it validates. */
interface ProjectLayerRead {
  raw: unknown;
  /** The layer, only when it validates: null with `issues`. A file that is not there is the empty layer. */
  layer: ConfigLayer | null;
  issues: string[];
}

/** Reads the project layer once, checked: what does not validate is never handed on as a `ConfigLayer`. */
async function readProjectLayer(workspace: string): Promise<ProjectLayerRead> {
  let raw: unknown;
  try {
    raw = YAML.parse((await readIfThere(projectConfigFile(workspace))) ?? '') ?? {};
  } catch (e) {
    return { raw: null, layer: null, issues: [(e as Error).message] };
  }
  const issues = validateConfigLayer(raw);
  return { raw, layer: issues.length ? null : (raw as ConfigLayer), issues };
}

/**
 * The layers in order: built-in, the libraries (those the user config lists, then the project's), the user config,
 * the project config. A later layer wins field by field, so a project can change what a library defines.
 */
async function loadLayers({ workspace, home = os.homedir() }: { workspace: string; home?: string }): Promise<{ layers: Layer[]; diagnostics: Diagnostic[]; files: string[] }> {
  const diagnostics: Diagnostic[] = [];
  const own: Layer[] = [];
  const files: [string, string][] = [['user', userConfigFile(home)], ['project', projectConfigFile(workspace)]];
  // A workspace inside the home folder must not load the same file twice.
  if (path.resolve(files[0]![1]) === path.resolve(files[1]![1])) files.shift();
  for (const [name, file] of files) {
    const r = await loadLayerFile(file, name);
    diagnostics.push(...r.diagnostics);
    if (r.layer) own.push(r.layer);
  }
  const libraries: Layer[] = [];
  const seen = new Set<string>();
  for (const layer of own) {
    for (const listed of layer.config.libraries ?? []) {
      if (!entryEnabled(listed)) continue;
      const file = libraryFile({ entry: entryPath(listed), baseDir: layer.baseDir, home });
      if (seen.has(file)) continue;
      seen.add(file);
      let label = libraryLabel(file);
      for (let n = 2; libraries.some((l) => l.name === `${LIBRARY_PREFIX}${label}`); n++) label = `${libraryLabel(file)}-${n}`;
      const r = await loadLibraryFile({ file, label, settings: entrySettings(listed), listedIn: layer.file });
      diagnostics.push(...r.diagnostics);
      if (r.layer) libraries.push({ ...r.layer, listedBy: layer.name === 'project' ? 'project' : 'user' });
    }
  }
  // Every file a layer comes from or would come from: one created later is a new config too.
  return { layers: [builtinLayer(), ...libraries, ...own], diagnostics, files: [...files.map(([, file]) => file), ...seen] };
}

const LIBRARY_FILE = 'library.yaml';

/** The folder (or .yaml file) a `libraries:` entry names. */
const entryPath = (e: LibraryEntry): string => (typeof e === 'string' ? e : e.path);
/** Whether a `libraries:` entry loads: one turned off stays listed. */
const entryEnabled = (e: LibraryEntry): boolean => typeof e === 'string' || e.enabled !== false;
/** Your values of the settings of the plugin a `libraries:` entry names. */
const entrySettings = (e: LibraryEntry): SettingValues => (typeof e === 'string' ? {} : e.settings ?? {});
/** Layer names of libraries: `library:<folder name>`. */
const LIBRARY_PREFIX = 'library:';
const isLibraryLayer = (name: string): boolean => name.startsWith(LIBRARY_PREFIX);

interface LibraryFileArgs {
  entry: string;
  baseDir: string;
  home?: string | undefined;
}

/** A library's file: the entry itself when it names a .yaml file, else library.yaml in that folder. `~` and relative paths resolve from the config that lists it. */
function libraryFile({ entry, baseDir, home = os.homedir() }: LibraryFileArgs): string {
  const abs = path.resolve(baseDir, entry.replace(/^~(?=$|[\\/])/, home));
  return /\.ya?ml$/i.test(abs) ? abs : path.join(abs, LIBRARY_FILE);
}

/** What a library is called on screen: its folder's name (or the file's, without .yaml). */
function libraryLabel(file: string): string {
  return path.basename(file) === LIBRARY_FILE ? path.basename(path.dirname(file)) : path.basename(file).replace(/\.ya?ml$/i, '');
}

interface LoadLibraryArgs {
  file: string;
  label: string;
  settings: SettingValues;
  /** The config that lists it, and so holds the settings. */
  listedIn: string | undefined;
}

/**
 * A library missing on this machine (a teammate's path, an unmounted disk) is a warning: the rest still loads, and a
 * scenario that needs its agents says so. A library that does not parse or holds more than agents and scenarios is an
 * error, as config.yaml would be. Your values of its settings are part of its layer, so what they loosen waits for your
 * approval as what the library says itself does; one that does not fit it (any more) is left out with a warning.
 */
async function loadLibraryFile({ file, label, settings, listedIn }: LoadLibraryArgs): Promise<{ layer?: Layer; diagnostics: Diagnostic[] }> {
  let raw: unknown;
  try {
    raw = YAML.parse(await readBounded(file)) ?? {};
  } catch (e) {
    if (missing(e)) return { diagnostics: [{ level: 'warning', code: 'library_missing', source: file, message: `library "${label}" is not at ${file}; its agents and scenarios are not loaded` }] };
    return { diagnostics: [{ level: 'error', code: 'yaml_invalid', source: file, message: `${file}: ${(e as Error).message}` }] };
  }
  // A plugin that needs what this build cannot do is not loaded at all: half of it would run. Asked first: what such a
  // plugin writes for a newer build may not validate here, and an error would stop every task.
  const lacking = lackingOf(raw);
  if (lacking.length) return { diagnostics: [{ level: 'warning', code: 'plugin_unsupported', source: file, message: `plugin "${label}" needs what this Claudestrator cannot do (${lacking.join(', ')}): update Claudestrator; its agents and scenarios are not loaded` }] };
  const issues = validateLibraryLayer(raw);
  if (issues.length) return { diagnostics: issues.map((m) => ({ level: 'error', code: 'library_invalid', source: file, message: `library "${label}": ${m}` })) };
  const set = withSettings(raw, settings);
  const { plugin: _manifest, ...config } = set.raw as ConfigLayer & { plugin?: unknown };
  const diagnostics = set.ignored.map(({ path: at, reason }): Diagnostic => ({ level: 'warning', code: 'plugin_setting_ignored', source: listedIn, message: `the setting ${at} of the plugin "${label}" is not applied: ${reason}; change it, or take it out of the plugin's entry under libraries` }));
  const backend = typeof _manifest === 'object' && _manifest !== null && 'backend' in _manifest && _manifest.backend !== undefined;
  return { layer: { name: `${LIBRARY_PREFIX}${label}`, baseDir: path.dirname(file), config, file, ...(backend && { backendDir: path.dirname(file) }) }, diagnostics };
}

const expandHome = (p: string, home: string = os.homedir()): string => p.replace(/^~(?=$|[\\/])/, home);

function toOp(layer: Layer, input: InstructionsInput | undefined): InstructionOp | undefined {
  if (input === undefined) return undefined;
  const dir = layer.baseDir;
  if (typeof input === 'string') return { mode: 'replace', text: input, source: `${layer.name} (inline)`, dir, layer: layer.name };
  const mode = input.mode || 'replace';
  if (input.file !== undefined) {
    const file = path.resolve(layer.baseDir, input.file);
    return { mode, file, source: file, dir, layer: layer.name };
  }
  return { mode, text: input.text ?? '', source: `${layer.name} (inline)`, dir, layer: layer.name };
}

/** The instructions of an agent's subagent file (`file:`), named from the file that names it. */
function subagentOp(layer: Layer, file: string | undefined): InstructionOp | undefined {
  if (file === undefined) return undefined;
  const abs = path.resolve(layer.baseDir, expandHome(file));
  return { mode: 'replace', file: abs, source: abs, dir: layer.baseDir, layer: layer.name, subagent: true };
}

function mergeLayers(layers: Layer[]): Merged {
  const merged: Merged = { agents: new Map(), limits: {}, repos: new Map(), serviceFrom: {}, jira: {}, policy: {}, scenarios: {}, groups: {}, instructions: {}, repoSets: {}, origins: {}, intake: {} };
  for (const layer of layers) {
    const c = layer.config;
    for (const [name, agent] of Object.entries(c.agents ?? {})) {
      const { instructions, writable, file, ...fields } = agent;
      const prev: Draft = merged.agents.get(name) ?? { ops: [], layers: [] };
      // A subagent file comes first: instructions next to it add to its body (config checks they do not replace it).
      const own = [subagentOp(layer, file), toOp(layer, instructions)].filter((o): o is InstructionOp => o !== undefined);
      // Named from the file that names them, like instruction files: a library's own folder stays its own wherever it is.
      // `~` stays for now, so the check of what is too wide reads it against the home folder the config is loaded for.
      const folders = writable && writable.map((dir) => (/^~(?=$|[\\/])/.test(dir) ? dir : path.resolve(layer.baseDir, dir)));
      merged.agents.set(name, { ...prev, ...defined(fields), ...(folders && { writable: folders }), ops: [...prev.ops, ...own], layers: [...prev.layers, layer.name] });
    }
    for (const [name, repo] of Object.entries(c.repos ?? {})) {
      const prev = merged.repos.get(name);
      // A service is replaced whole by a later layer that names it; the others stay.
      const services = repo.services ? { ...prev?.services, ...repo.services } : prev?.services;
      for (const svc of Object.keys(repo.services ?? {})) merged.serviceFrom[`${name}/${svc}`] = layer.name;
      merged.repos.set(name, { ...prev, ...defined(repo), ...(services && { services }) });
    }
    if (c.pipeline) merged.pipeline = { names: [...c.pipeline], source: layer.name };
    // A later layer replaces a whole scenario: its list, `false` (removed) or a custom scenario.
    for (const [name, value] of Object.entries(c.scenarios ?? {})) merged.scenarios[name] = { value: clone(value), source: layer.name, dir: layer.baseDir };
    // Groups and instructions too: a later layer replaces the whole entry.
    Object.assign(merged.groups, clone(c.groups ?? {}));
    Object.assign(merged.instructions, clone(c.instructions ?? {}));
    Object.assign(merged.repoSets, clone(c.repoSets ?? {}));
    if (c.limits) merged.limits = { ...merged.limits, ...defined(c.limits) };
    if (c.language) merged.language = c.language;
    if (c.baseBranch) merged.baseBranch = c.baseBranch;
    if (c.intake) merged.intake = { ...merged.intake, ...defined(c.intake) };
    if (c.jira && c.jira.allowedProjects) merged.jira = { allowedProjects: [...c.jira.allowedProjects] };
    if (c.policy) merged.policy = { ...merged.policy, ...defined(c.policy) };
    if (c.git && c.git.mode) merged.gitMode = c.git.mode;
    if (c.context) merged.context = c.context.map((f) => path.resolve(layer.baseDir, f));
  }
  return merged;
}

interface ApplyFlagsArgs {
  merged: Merged;
  flags: Flags;
  diagnostics: Diagnostic[];
}

/** `only` enables exactly the named agents, `no` then disables names; both refer to known agents. */
function applyFlags({ merged, flags, diagnostics }: ApplyFlagsArgs): void {
  const no = flags.no ?? [];
  const only = flags.only ?? [];
  for (const name of new Set([...no, ...only])) {
    if (!merged.agents.has(name)) diagnostics.push({ level: 'error', code: 'unknown_flag_agent', agent: name, source: 'flags', message: `flag names unknown agent "${name}"` });
  }
  for (const name of only.filter((n) => no.includes(n))) {
    diagnostics.push({ level: 'error', code: 'conflicting_flags', agent: name, source: 'flags', message: `"${name}" is both in --only and --no` });
  }
  if (only.length > 0) for (const [name, draft] of merged.agents) draft.enabled = only.includes(name);
  for (const name of no) {
    const draft = merged.agents.get(name);
    if (draft) draft.enabled = false;
  }
}

export type { ProjectLayerRead };
export { readProjectLayer, loadLayerFile, loadLayers, LIBRARY_FILE, entryPath, entryEnabled, entrySettings, LIBRARY_PREFIX, isLibraryLayer, libraryFile, libraryLabel, expandHome, mergeLayers, applyFlags };
