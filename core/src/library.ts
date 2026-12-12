// Libraries: agents and scenarios kept in a folder of their own (library.yaml, with the instruction files in prompts/),
// listed under `libraries:` in the user config (for all of your projects) or in a project's config (for the team).
// config.ts loads them as layers; this module lists, adds and removes them, and moves a project's own agents and
// scenarios into one.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { CONFIG_DIR, LIBRARY_FILE, PROMPTS_DIR, editProjectConfig, editYamlFile, libraryFile, libraryLabel, projectConfigFile, projectInstructionsProblem, projectSnapshotsDir, userConfigFile, userSnapshotsDir, validProjectLayer, withConfigRollback, withStepTexts, writeIn } from './config';
import { exists, writeAtomic, writeBelow } from './files';
import { entryEnabled, entryPath, entrySettings, expandHome } from './config-layers';
import { agentOf, flattenSteps } from './steps';
import { lackingOf, pluginOf, withSettings } from './plugin';
import type { SettingValues } from './plugin';
import { validateConfigLayer, validateLibraryLayer } from './protocol';
import type { AgentLayer, ConfigLayer, CustomScenarioLayer } from './config';
import type { LibraryEntry } from './config-types';
import type { LibraryView as LibraryInfo } from './wire';

type Scope = LibraryInfo['scope'];

interface Where {
  workspace: string;
  home?: string | undefined;
}

const homeOf = (home: string | undefined): string => home ?? os.homedir();

function configOf(scope: Scope, { workspace, home }: Where): string {
  return scope === 'user' ? userConfigFile(homeOf(home)) : projectConfigFile(workspace);
}

/** Where that config's earlier versions are kept. */
async function snapshotsOf(scope: Scope, { workspace, home }: Where): Promise<string> {
  return scope === 'user' ? userSnapshotsDir(homeOf(home)) : projectSnapshotsDir({ workspace, home });
}

/** A YAML file's data; {} when it is not there. Throws when it does not parse. */
async function readYaml(file: string): Promise<unknown> {
  const text = await fs.promises.readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return '';
    throw e;
  });
  return YAML.parse(text) ?? {};
}

/** The `libraries:` entries a config lists; none when it does not exist or does not parse (loadConfig reports that). */
async function entriesOf(file: string): Promise<LibraryEntry[]> {
  try {
    const raw = (await readYaml(file)) as ConfigLayer;
    return Array.isArray(raw.libraries) ? raw.libraries.filter((e) => typeof e === 'string' || (e !== null && typeof e === 'object' && typeof e.path === 'string')) : [];
  } catch {
    return [];
  }
}

/**
 * What a library's file holds, as the Plugins page and the side rail show it: validated first, as loading it is, so a
 * broken manifest is the library's error rather than every screen's. A plugin made for a newer build is not validated
 * (what it says may not be valid here): only its name and what it needs are shown.
 */
function describeLibrary(raw: unknown, values: SettingValues): Pick<LibraryInfo, 'agents' | 'scenarios' | 'plugin' | 'error'> {
  const missing = lackingOf(raw);
  if (missing.length) {
    const m = (raw as { plugin: Record<string, unknown> }).plugin;
    const name = typeof m.name === 'string' ? m.name : 'plugin';
    return { agents: [], scenarios: [], plugin: { name, requires: (m.requires as unknown[]).filter((r): r is string => typeof r === 'string'), missing, triggers: [], pages: [], settings: [] } };
  }
  const issues = validateLibraryLayer(raw);
  if (issues.length) return { agents: [], scenarios: [], error: issues.join('; ') };
  const layer = raw as ConfigLayer;
  const plugin = pluginOf(raw, values);
  return { agents: Object.keys(layer.agents ?? {}), scenarios: Object.keys(layer.scenarios ?? {}), ...(plugin && { plugin }) };
}

/** Every library the user config and the project config list, in the order they load, with what each holds. */
async function listLibraries(where: Where): Promise<LibraryInfo[]> {
  const out: LibraryInfo[] = [];
  for (const scope of ['user', 'project'] as const) {
    const config = configOf(scope, where);
    for (const listed of await entriesOf(config)) {
      const entry = entryPath(listed);
      const file = libraryFile({ entry, baseDir: path.dirname(config), home: homeOf(where.home) });
      if (out.some((l) => l.file === file)) continue;
      const info: LibraryInfo = { file, label: libraryLabel(file), scope, entry, enabled: entryEnabled(listed), exists: await exists(file), agents: [], scenarios: [] };
      if (info.exists) {
        try {
          Object.assign(info, describeLibrary(await readYaml(file), entrySettings(listed)));
        } catch (e) {
          info.error = (e as Error).message;
        }
      }
      out.push(info);
    }
  }
  return out;
}

interface EntryForArgs {
  dir: string;
  scope: Scope;
  where: Where;
}

/**
 * How a config should name a library folder: relative to the project's .claudestrator/ when the library lives inside
 * the workspace (so it works in every clone), `~/…` when it is under the home folder, else absolute.
 */
function entryFor({ dir, scope, where }: EntryForArgs): string {
  const abs = path.resolve(dir);
  const home = homeOf(where.home);
  const inside = (root: string): boolean => abs === root || abs.startsWith(root + path.sep);
  if (scope === 'project' && inside(path.resolve(where.workspace))) {
    const rel = path.relative(path.join(where.workspace, CONFIG_DIR), abs).split(path.sep).join('/');
    return rel.startsWith('.') ? rel : `./${rel}`;
  }
  if (inside(home)) return `~/${path.relative(home, abs).split(path.sep).join('/')}`;
  return abs;
}

/** Where a library keeps the subagent files its agents name (`file:`). */
const AGENTS_DIR = 'agents';

const LIBRARY_TEMPLATE = `# Claudestrator library: agents and scenarios, written as in .claudestrator/config.yaml.
# Instruction files go in ${PROMPTS_DIR}/ next to this file. A project uses the library when its config, or
# ~/.claudestrator/config.yaml, lists this folder under \`libraries:\`.
agents: {}
scenarios: {}
`;

/**
 * Lists a library in the user or the project config: a folder with a library.yaml, or a library's .yaml file of
 * another name (prowl's `.claude/prowl.yaml`), listed as that file. A folder without a library.yaml gets an empty one
 * with `create`; otherwise, as a missing file, that is an error. Undone if the config no longer resolves with it (a
 * broken library.yaml).
 */
async function addLibrary({ source, scope, create = false, ...where }: Where & { source: string; scope: Scope; create?: boolean }): Promise<LibraryInfo> {
  const file = libraryFile({ entry: source, baseDir: process.cwd(), home: homeOf(where.home) });
  if ((await listLibraries(where)).some((l) => l.file === file)) throw new Error(`${libraryLabel(file)} is already one of this project's libraries`);
  const named = path.basename(file) !== LIBRARY_FILE;
  if (!(await exists(file)) && (named || !create)) throw new Error(named ? `There is no ${file}` : `There is no ${LIBRARY_FILE} in ${path.dirname(file)}`);
  const config = configOf(scope, where);
  // A library.yaml is listed by its folder, as one written by hand is; a file of another name, by itself.
  const entry = entryFor({ dir: named ? file : path.dirname(file), scope, where });
  await withConfigRollback(where, async (remember) => {
    await remember(config);
    if (!(await exists(file))) {
      await remember(file);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await writeAtomic(file, LIBRARY_TEMPLATE);
    }
    const entries = await entriesOf(config);
    await editYamlFile(config, (doc) => writeIn({ doc, at: ['libraries'], value: [...entries, entry] }), { validate: validateConfigLayer, what: config, snapshots: await snapshotsOf(scope, where) });
  });
  return (await listLibraries(where)).find((l) => l.file === file)!;
}

/** Stops listing a library. Undone, with the reason, when the project needs it (a scenario names its agents). */
async function removeLibrary({ file, scope, ...where }: Where & { file: string; scope: Scope }): Promise<void> {
  const config = configOf(scope, where);
  const rest = (await entriesOf(config)).filter((e) => !names({ entry: e, config, file, where }));
  await withConfigRollback(where, async (remember) => {
    await remember(config);
    await editYamlFile(config, (doc) => writeIn({ doc, at: ['libraries'], value: rest.length ? rest : undefined }), { validate: validateConfigLayer, what: config, snapshots: await snapshotsOf(scope, where) });
  });
}

interface NamesArgs {
  entry: LibraryEntry;
  config: string;
  file: string;
  where: Where;
}

/** Whether a `libraries:` entry of `config` is the library at `file`. */
const names = ({ entry, config, file, where }: NamesArgs): boolean => libraryFile({ entry: entryPath(entry), baseDir: path.dirname(config), home: homeOf(where.home) }) === file;

/** A `libraries:` entry as short as it can be: the path alone, unless it is turned off or has settings of yours. */
function entryOf({ path: at, enabled, settings }: { path: string; enabled: boolean; settings: SettingValues }): LibraryEntry {
  const set = Object.keys(settings).length > 0;
  return enabled && !set ? at : { path: at, ...(!enabled && { enabled }), ...(set && { settings }) };
}

/**
 * Turns a library on or off where a config lists it: one turned off stays listed (`{ path, enabled: false }`) and does
 * not load. Undone, with the reason, when the config no longer resolves (a scenario of the project runs its agents).
 */
async function setLibraryEnabled({ file, scope, enabled, ...where }: Where & { file: string; scope: Scope; enabled: boolean }): Promise<void> {
  const config = configOf(scope, where);
  const entries = await entriesOf(config);
  if (!entries.some((e) => names({ entry: e, config, file, where }))) throw new Error(`${libraryLabel(file)} is not listed in ${config}`);
  const next = entries.map((e) => (names({ entry: e, config, file, where }) ? entryOf({ path: entryPath(e), enabled, settings: entrySettings(e) }) : e));
  await withConfigRollback(where, async (remember) => {
    await remember(config);
    await editYamlFile(config, (doc) => writeIn({ doc, at: ['libraries'], value: next }), { validate: validateConfigLayer, what: config, snapshots: await snapshotsOf(scope, where) });
  });
}

interface EditSettingsArgs {
  lib: LibraryInfo;
  where: Where;
  /** The settings the entry has, as they should be. */
  edit: (settings: SettingValues) => SettingValues;
}

/**
 * Changes your values of a plugin's settings, in the config that lists it. In the project's, what the change itself
 * loosens is approved by it, as any edit of yours there (editProjectConfig). Undone, with the reason, when the config
 * no longer resolves.
 */
async function editSettings({ lib, where, edit }: EditSettingsArgs): Promise<void> {
  const config = configOf(lib.scope, where);
  const isIt = (entry: LibraryEntry): boolean => names({ entry, config, file: lib.file, where });
  await withConfigRollback(where, async (remember) => {
    await remember(config);
    const next = (await entriesOf(config)).map((e) => (isIt(e) ? entryOf({ path: entryPath(e), enabled: entryEnabled(e), settings: edit(entrySettings(e)) }) : e));
    const mutate = (doc: YAML.Document): void => writeIn({ doc, at: ['libraries'], value: next });
    if (lib.scope === 'project') await editProjectConfig(where.workspace, mutate, { home: where.home });
    else await editYamlFile(config, mutate, { validate: validateConfigLayer, what: config, snapshots: await snapshotsOf(lib.scope, where) });
  });
}

/** The plugin at `file` and the setting its manifest has at `at`. */
async function settingOf({ file, at, where }: { file: string; at: string; where: Where }): Promise<{ lib: LibraryInfo; label: string }> {
  const lib = (await listLibraries(where)).find((l) => l.file === file);
  if (!lib) throw new Error(`${libraryLabel(file)} is not a library of this project or of yours`);
  const setting = lib.plugin && lib.plugin.settings.find((s) => s.path === at);
  if (!setting) throw new Error(`${lib.label} has no setting at ${at}`);
  return { lib, label: setting.label };
}

/**
 * Keeps your value of a plugin's setting in the config that lists the plugin, whose own file stays as it is: one that
 * is generated, or updated, would lose it. Only a setting its manifest names, and a value that fits it.
 */
async function setPluginSetting({ file, path: at, value, ...where }: Where & { file: string; path: string; value: unknown }): Promise<void> {
  const { lib, label } = await settingOf({ file, at, where });
  const raw = await readYaml(file);
  await editSettings({
    lib,
    where,
    edit: (settings) => {
      const next = { ...settings, [at]: value };
      const refused = withSettings(raw, next).ignored.find((i) => i.path === at);
      if (refused) throw new Error(`${label}: ${refused.reason}`);
      return next;
    },
  });
}

/** Drops your value of a plugin's setting: the plugin's own counts again. */
async function resetPluginSetting({ file, path: at, ...where }: Where & { file: string; path: string }): Promise<void> {
  const { lib } = await settingOf({ file, at, where });
  await editSettings({ lib, where, edit: ({ [at]: _dropped, ...rest }) => rest });
}

const defined = <T extends object>(obj: T): Partial<T> => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

/**
 * Moves what this project's config defines (agents, custom scenarios) into one of its libraries. A scenario brings the
 * agents of this project's own that it runs; an agent brings its instructions file (prompts/<file> in the library, and
 * the project's copy is removed). The same names in the library are replaced. Undone if the config no longer resolves.
 */
async function moveToLibrary({ library, agents = [], scenarios = [], ...where }: Where & { library: string; agents?: string[]; scenarios?: string[] }): Promise<{ agents: string[]; scenarios: string[] }> {
  const target = (await listLibraries(where)).find((l) => l.file === library);
  if (!target) throw new Error('That is not one of this project\'s libraries');
  if (!target.exists) throw new Error(`Library ${target.label} is not at ${target.file}`);
  if (!target.enabled) throw new Error(`Library ${target.label} is turned off: turn it on first, or what moves into it stops loading`);
  const project = await validProjectLayer(where.workspace);
  const own = project.agents ?? {};
  const names = new Set(agents);
  for (const id of scenarios) {
    const entry = project.scenarios?.[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`"${id}" is not a scenario of this project's own`);
    for (const { step } of flattenSteps(entry.agents)) {
      const name = agentOf(step);
      if (own[name]) names.add(name);
    }
  }
  for (const name of names) if (!own[name]) throw new Error(`"${name}" is not defined in this project's config`);

  const projectDir = path.join(where.workspace, CONFIG_DIR);
  const libraryDir = path.dirname(target.file);
  return withConfigRollback(where, async (remember) => {
    await remember(target.file);
    const moved: Record<string, AgentLayer> = {};
    const leftBehind: string[] = [];
    for (const name of names) {
      let def: AgentLayer = { ...own[name]! };
      const ins = def.instructions;
      if (ins && typeof ins === 'object' && ins.file !== undefined) {
        const source = path.resolve(projectDir, ins.file);
        // One the project's config may not name (a credential, a file outside the workspace) is not copied: it stays
        // named, and the library's config says it cannot be read.
        const content = (await projectInstructionsProblem(source, where)) ? null : await fs.promises.readFile(source, 'utf8').catch(() => null);
        if (content !== null) {
          const rel = `${PROMPTS_DIR}/${path.basename(source)}`;
          const dest = path.join(libraryDir, rel);
          const there = await fs.promises.readFile(dest, 'utf8').catch(() => null);
          if (there !== null && path.resolve(dest) !== source && there !== content) throw new Error(`Library ${target.label} already has a different ${rel}`);
          await remember(dest);
          await writeBelow({ base: libraryDir, rel, text: content });
          def = { ...def, instructions: { ...ins, file: `./${rel}` } };
          // The project's copy goes, unless it lives outside its prompts/ (a file the user keeps elsewhere).
          if (source.startsWith(path.join(projectDir, PROMPTS_DIR) + path.sep) && path.resolve(dest) !== source) leftBehind.push(source);
        }
      }
      // A subagent file goes as agents/<file> of the library. The project's copy stays: Claude Code may use it too.
      if (def.file !== undefined) {
        const source = path.resolve(projectDir, expandHome(def.file));
        const content = (await projectInstructionsProblem(source, where)) ? null : await fs.promises.readFile(source, 'utf8').catch(() => null);
        if (content !== null) {
          const rel = `${AGENTS_DIR}/${path.basename(source)}`;
          const dest = path.join(libraryDir, rel);
          const there = await fs.promises.readFile(dest, 'utf8').catch(() => null);
          if (there !== null && path.resolve(dest) !== source && there !== content) throw new Error(`Library ${target.label} already has a different ${rel}`);
          await remember(dest);
          await writeBelow({ base: libraryDir, rel, text: content });
          def = { ...def, file: `./${rel}` };
        }
      }
      moved[name] = def;
    }
    // A step's instructions file is named from the project's folder: in the library they go as their text.
    const movedScenarios = await Promise.all(scenarios.map(async (id) => [id, await withStepTexts(project.scenarios![id] as CustomScenarioLayer, where)] as const));
    await editYamlFile(
      target.file,
      (doc) => {
        // `agents: {}` (as a new library has it) would keep everything added to it on one line.
        for (const key of ['agents', 'scenarios']) {
          const node = doc.get(key, true);
          if (YAML.isMap(node)) node.flow = false;
        }
        // Into what the library has there already, so its comments stay.
        for (const [name, def] of Object.entries(moved)) writeIn({ doc, at: ['agents', name], value: defined(def) });
        for (const [id, entry] of movedScenarios) writeIn({ doc, at: ['scenarios', id], value: entry });
      },
      { validate: validateLibraryLayer, what: `library ${target.label}` }
    );
    await editProjectConfig(where.workspace, (doc) => {
      for (const name of names) doc.deleteIn(['agents', name]);
      for (const id of scenarios) doc.deleteIn(['scenarios', id]);
      const left = doc.getIn(['scenarios']) as YAML.YAMLMap | undefined;
      if (left && YAML.isMap(left) && left.items.length === 0) doc.deleteIn(['scenarios']);
    });
    for (const file of leftBehind) {
      await remember(file);
      await fs.promises.rm(file, { force: true });
    }
    return { agents: [...names], scenarios };
  });
}

export type { LibraryInfo, Scope };
export { listLibraries, addLibrary, removeLibrary, setLibraryEnabled, setPluginSetting, resetPluginSetting, moveToLibrary };
