// A Claude Code subagent file (.claude/agents/<name>.md): YAML frontmatter between `---` lines, then the agent's
// instructions. An agent of the config names one with `file:`; its frontmatter gives what the config leaves out.
import * as YAML from 'yaml';

/** What a subagent's frontmatter says that a Claudestrator agent reads. */
interface SubagentFields {
  name?: string;
  description?: string;
  model?: string;
  tools?: string[];
}

interface Subagent {
  fields: SubagentFields;
  /** The instructions: the file without its frontmatter. */
  body: string;
  /** Why the frontmatter was not read, when it was there and is not YAML of fields. */
  problem?: string;
}

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Claude Code writes tools as `Read, Grep, Glob`; a YAML list says the same. */
function toolsOf(v: unknown): string[] | undefined {
  const list = typeof v === 'string' ? v.split(',') : Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : [];
  const tools = list.map((t) => t.trim()).filter(Boolean);
  return tools.length ? tools : undefined;
}

/** The subagent in a file's text. A file without frontmatter is all instructions. */
function parseSubagent(source: string): Subagent {
  const content = source.replace(/^\uFEFF/, '');
  const m = FRONTMATTER.exec(content);
  if (!m) return { fields: {}, body: content.trim() };
  const body = content.slice(m[0].length).trim();
  let raw: unknown;
  try {
    raw = YAML.parse(m[1]!);
  } catch (e) {
    return { fields: {}, body, problem: `its frontmatter is not YAML: ${(e as Error).message.split('\n')[0]}` };
  }
  if (raw === null || raw === undefined) return { fields: {}, body };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { fields: {}, body, problem: 'its frontmatter is not a map of fields' };
  const r = raw as Record<string, unknown>;
  const model = text(r.model);
  const tools = toolsOf(r.tools);
  const fields: SubagentFields = {
    ...(text(r.name) && { name: text(r.name)! }),
    ...(text(r.description) && { description: text(r.description)! }),
    // `inherit` is Claude Code's word for "the session's model", which is what an agent without one runs with here.
    ...(model && model !== 'inherit' && { model }),
    ...(tools && { tools }),
  };
  return { fields, body };
}

export type { Subagent, SubagentFields };
export { parseSubagent };
