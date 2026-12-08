// A plugin: a library whose library.yaml has a `plugin` manifest (validated by protocol.ts). It says what it needs of
// this engine (`requires`), what starts it (`triggers`, which a hook acts on: the engine itself watches nothing), and
// which of its values its page shows as a form (`settings`, each a path into its library.yaml). Pure.
import { EFFORTS } from './protocol';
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
];

type Manifest = Omit<PluginView, 'missing' | 'settings'> & { settings?: Omit<PluginSettingView, 'value'>[] };

/** A path's parts: the keys, and list indexes as numbers. */
const partsOf = (at: string): (string | number)[] => at.split('.').map((k) => (/^\d+$/.test(k) ? Number(k) : k));

/** The value at a setting's path in the library's data; undefined when nothing is there. */
function valueAt(raw: unknown, at: string): unknown {
  let v: unknown = raw;
  for (const k of partsOf(at)) {
    if (v === null || typeof v !== 'object') return undefined;
    v = (v as Record<string | number, unknown>)[k];
  }
  return v;
}

/** The manifest of a library's data, with what this engine lacks and each setting's value; null: no plugin. */
function pluginOf(raw: unknown): PluginView | null {
  const m = raw !== null && typeof raw === 'object' ? ((raw as { plugin?: Manifest }).plugin ?? null) : null;
  if (!m) return null;
  const requires = m.requires ?? [];
  return {
    name: m.name,
    ...(m.version !== undefined && { version: m.version }),
    ...(m.description !== undefined && { description: m.description }),
    requires,
    missing: requires.filter((r) => !CAPABILITIES.includes(r)),
    triggers: m.triggers ?? [],
    settings: (m.settings ?? []).map((s) => ({ ...s, value: valueAt(raw, s.path) })),
  };
}

const SEVERITIES = ['blocker', 'major', 'minor'];

/** Why `value` cannot be a setting of this type; null: it can. A model is a Claude model's name or alias. */
function settingIssue(type: PluginSettingView['type'], value: unknown): string | null {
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
    default: {
      const unhandled: never = type;
      return `unknown type ${String(unhandled)}`;
    }
  }
}

export { CAPABILITIES, partsOf, pluginOf, settingIssue, valueAt };
