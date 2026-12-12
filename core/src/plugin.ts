// A plugin: a library whose library.yaml has a `plugin` manifest (validated by protocol.ts). It says what it needs of
// this engine (`requires`), what starts it (`triggers`, which a hook acts on: the engine itself watches nothing), and
// which of its values its page shows as a form (`settings`, each a path into its library.yaml). Your values of those
// are kept by the config that lists it and put over its data when it loads (`withSettings`): its file stays as its
// author wrote it. Pure.
import { EFFORTS, validateLibraryLayer } from './protocol';
import type { PluginSettingView, PluginView } from './wire';

/**
 * What this engine can do that a plugin may need, by name. A plugin that needs one it does not have is not loaded,
 * and its page says which: an older build does not run half of it.
 */
const CAPABILITIES: readonly string[] = [
  // An agent's instructions from a Claude Code subagent file (`file:`).
  'subagent-file',
  // A Loop's own limits (`until`) and the severities its fix rounds fix (`fix`).
  'loop-until',
  // A pull request's review fixes its findings on the pull request's branch.
  'pr-fix',
  // `pr.push`: its fixes pushed unasked to a pull request of yours, or kept local.
  'pr-push',
  // `pr.post`, `pr.postWhen`: one summary comment, replaced by the next review.
  'pr-summary',
  // `claudestrator start --once`: a trigger's start is not repeated for one commit.
  'pr-once',
  // This manifest: requires, triggers, settings.
  'plugin',
  // Your values of its settings are kept in the config, not in its file (one it writes itself, or an update replaces).
  'plugin-settings',
  // `backend` and `pages`: a program of its own, run once you allow it, whose pages the dashboard shows.
  'plugin-pages',
];

type Setting = Omit<PluginSettingView, 'value' | 'own'>;
type Manifest = Omit<PluginView, 'missing' | 'settings' | 'pages'> & { settings?: Setting[]; pages?: PluginView['pages'] };
/** Your values of a plugin's settings, by path, as its `libraries:` entry has them. */
type SettingValues = Readonly<Record<string, unknown>>;

/** A path's parts: the keys, and list indexes as numbers. */
const partsOf = (at: string): (string | number)[] => at.split('.').map((k) => (/^\d+$/.test(k) ? Number(k) : k));

/** The value at a setting's path in the library's data; undefined when nothing is there. */
function valueAt(raw: unknown, at: string): unknown {
  let v: unknown = raw;
  for (const k of partsOf(at)) {
    if (v === null || typeof v !== 'object' || !Object.hasOwn(v, k)) return undefined;
    v = (v as Record<string | number, unknown>)[k];
  }
  return v;
}

/**
 * Writes `value` at a setting's path, making the maps missing on the way (a scenario without `pr`). False when the path
 * leads nowhere: an agent or scenario that is not there, a list too short, a plain value in the way.
 */
function setAt({ raw, at, value }: { raw: unknown; at: string; value: unknown }): boolean {
  const parts = partsOf(at);
  const last = parts.pop()!;
  let v = raw;
  for (const [depth, k] of parts.entries()) {
    if (v === null || typeof v !== 'object') return false;
    const here = v as Record<string | number, unknown>;
    if (!Object.hasOwn(here, k)) {
      // `agents` or `scenarios`, and the one it names, are the plugin's to bring.
      if (depth < 2 || Array.isArray(v) || typeof parts[depth + 1] === 'number') return false;
      here[k] = {};
    }
    v = here[k];
  }
  if (v === null || typeof v !== 'object' || (Array.isArray(v) && !Object.hasOwn(v, last))) return false;
  (v as Record<string | number, unknown>)[last] = value;
  return true;
}

const manifestOf = (raw: unknown): Manifest | null => (raw !== null && typeof raw === 'object' ? ((raw as { plugin?: Manifest }).plugin ?? null) : null);

/** What a library's data says it needs that this engine lacks. Read before the data is validated: a newer manifest may not be valid here. */
function lackingOf(raw: unknown): string[] {
  const requires: unknown = manifestOf(raw)?.requires;
  return Array.isArray(requires) ? requires.filter((r): r is string => typeof r === 'string' && !CAPABILITIES.includes(r)) : [];
}

/**
 * A library's data with your values of its settings over it, and those left out with why: a path its manifest does not
 * name (an update dropped it), a value not of the setting's type, or one the library would not be valid with.
 */
function withSettings(raw: unknown, values: SettingValues): { raw: unknown; ignored: { path: string; reason: string }[] } {
  const settings = manifestOf(raw)?.settings ?? [];
  const ignored: { path: string; reason: string }[] = [];
  let out = raw;
  for (const [at, value] of Object.entries(values)) {
    const setting = settings.find((s) => s.path === at);
    const next = structuredClone(out);
    const reason = !setting ? 'the plugin has no such setting'
      : settingIssue(setting, value) ?? (setAt({ raw: next, at, value }) ? validateLibraryLayer(next).join('; ') : 'its library.yaml has no place for it');
    if (reason) ignored.push({ path: at, reason });
    else out = next;
  }
  return { raw: out, ignored };
}

/** The manifest of a library's data, with what this engine lacks and each setting's value, yours over its own; null: no plugin. */
function pluginOf(raw: unknown, values: SettingValues = {}): PluginView | null {
  const m = manifestOf(raw);
  if (!m) return null;
  const requires = m.requires ?? [];
  const { raw: now, ignored } = withSettings(raw, values);
  const isOwn = (at: string): boolean => Object.hasOwn(values, at) && !ignored.some((i) => i.path === at);
  return {
    name: m.name,
    ...(m.version !== undefined && { version: m.version }),
    ...(m.description !== undefined && { description: m.description }),
    requires,
    missing: lackingOf(raw),
    triggers: m.triggers ?? [],
    pages: m.pages ?? [],
    ...(m.backend && { backend: { script: m.backend.script, args: m.backend.args ?? [] } }),
    ...(m.menu && { menu: { title: m.menu.title, ...(m.menu.icon !== undefined && { icon: m.menu.icon }) } }),
    settings: (m.settings ?? []).map((s) => ({ ...s, value: valueAt(now, s.path), ...(isOwn(s.path) && { own: { base: valueAt(raw, s.path) } }) })),
  };
}

const SEVERITIES = ['blocker', 'major', 'minor'];

/** Why `value` cannot be this setting's; null: it can. A model is a Claude model's name or alias. */
function settingIssue({ type, options = [] }: Pick<Setting, 'type' | 'options'>, value: unknown): string | null {
  switch (type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'expected a number';
    case 'text':
    case 'model':
      return typeof value === 'string' && value.trim() !== '' ? null : 'expected text';
    case 'boolean':
      return typeof value === 'boolean' ? null : 'expected on or off';
    case 'effort':
      return typeof value === 'string' && (EFFORTS as readonly string[]).includes(value) ? null : `expected one of ${EFFORTS.join(', ')}`;
    case 'severities':
      return Array.isArray(value) && value.length > 0 && value.every((x) => typeof x === 'string' && SEVERITIES.includes(x)) ? null : `expected some of ${SEVERITIES.join(', ')}`;
    case 'choice':
      return typeof value === 'string' && options.includes(value) ? null : `expected one of ${options.join(', ')}`;
    default: {
      const unhandled: never = type;
      return `unknown type ${String(unhandled)}`;
    }
  }
}

export type { SettingValues };
export { CAPABILITIES, lackingOf, pluginOf, withSettings };
