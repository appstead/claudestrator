// The `claudestrator.*` settings' defaults, as the VS Code extension declares them (vscode/package.json,
// `contributes.configuration`): every host that keeps the settings itself starts from them, so none differs from VS Code.
import { isRecord } from './narrow';

const SETTING_PREFIX = 'claudestrator.';

/** `{ 'claudestrator.notifications': 'all', … }` from an extension manifest; anything not shaped like one is skipped. */
function settingDefaults(manifest: unknown): Record<string, unknown> {
  const contributes = isRecord(manifest) ? manifest.contributes : undefined;
  const configuration = isRecord(contributes) ? contributes.configuration : undefined;
  const sections = Array.isArray(configuration) ? configuration : [configuration];
  const out: Record<string, unknown> = {};
  for (const section of sections) {
    const properties = isRecord(section) ? section.properties : undefined;
    if (!isRecord(properties)) continue;
    for (const [key, spec] of Object.entries(properties)) {
      if (key.startsWith(SETTING_PREFIX) && isRecord(spec) && 'default' in spec) out[key] = spec.default;
    }
  }
  return out;
}

export { SETTING_PREFIX, settingDefaults };
