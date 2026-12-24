// What the agents of merged layers are once their subagent files are read and `extends` is followed: shared by the
// config as it runs (config-resolve.ts) and by the check of what a project's config gives them (config-approval.ts).
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { READ_ONLY, WRITE } from './config-builtin';
import { isLibraryLayer, mergeLayers } from './config-layers';
import type { Draft, Inherited, InstructionOp, Layer, ReadFile } from './config-types';
import { readBounded, within } from './config-util';
import { ENV_FILE, SECRET_PATHS } from './settings';
import { parseSubagent } from './subagent';
import type { Diagnostic, Output } from './types';

/**
 * The tools of an agent whose config names none. An agent always runs with a list: without one Claude Code would offer
 * every tool it has, among them ones that reach outside the sandbox or run commands the guard never reads.
 */
const defaultTools = (output: Output | undefined): string[] => (output === 'code' || output === 'tests' ? WRITE : READ_ONLY);

interface SubagentFieldsArgs {
  drafts: Map<string, Draft>;
  read: ReadFile;
  diags: Diagnostic[];
}

/**
 * Fills in, from each agent's subagent file, the description, model and tools its config leaves out. A file that
 * cannot be read is left to its instructions to report.
 */
function subagentFields({ drafts, read, diags }: SubagentFieldsArgs): void {
  for (const [name, draft] of drafts) {
    const op = draft.ops.filter((o) => o.subagent).pop();
    if (!op || op.file === undefined) continue;
    let text: string;
    try {
      text = read(op.file);
    } catch {
      continue;
    }
    const { fields, problem } = parseSubagent(text);
    if (problem) diags.push({ level: 'warning', code: 'subagent_frontmatter', agent: name, source: op.file, message: `the subagent file of "${name}" (${op.file}) is read as instructions only: ${problem}` });
    if (fields.name && fields.name !== name) diags.push({ level: 'warning', code: 'subagent_name', agent: name, source: op.file, message: `agent "${name}" uses ${op.file}, whose name is "${fields.name}"` });
    drafts.set(name, {
      ...draft,
      ...(draft.description === undefined && fields.description && { description: fields.description }),
      ...(draft.model === undefined && fields.model && { model: fields.model }),
      ...(draft.tools === undefined && fields.tools && { tools: fields.tools }),
    });
  }
}

/** Walks `extends` for every agent. Agents in a cycle or with a missing base map to nothing. */
function resolveExtends(drafts: Map<string, Draft>, diags: Diagnostic[]): Map<string, Inherited> {
  const done = new Map<string, Inherited | null>();
  const visit = (name: string, stack: string[]): Inherited | null => {
    if (done.has(name)) return done.get(name)!;
    if (stack.includes(name)) {
      const cycle = [...stack.slice(stack.indexOf(name)), name].join(' → ');
      diags.push({ level: 'error', code: 'extends_cycle', agent: name, message: `extends cycle: ${cycle}` });
      for (const member of stack.slice(stack.indexOf(name))) done.set(member, null);
      return null;
    }
    const draft = drafts.get(name)!;
    let base: Inherited = { lineage: [], ops: [] };
    if (draft.extends !== undefined) {
      if (!drafts.has(draft.extends)) {
        diags.push({ level: 'error', code: 'extends_unknown', agent: name, message: `agent "${name}" extends unknown agent "${draft.extends}"` });
        done.set(name, null);
        return null;
      }
      const parent = visit(draft.extends, [...stack, name]);
      if (parent === null) {
        if (!done.has(name)) {
          diags.push({ level: 'error', code: 'extends_invalid_base', agent: name, message: `agent "${name}" extends "${draft.extends}", which cannot be resolved` });
          done.set(name, null);
        }
        return null;
      }
      base = parent;
    }
    const result: Inherited = {
      lineage: [...base.lineage, name],
      description: draft.description ?? base.description,
      model: draft.model ?? base.model,
      tools: draft.tools ?? base.tools,
      disallowedTools: draft.disallowedTools ?? base.disallowedTools,
      mcp: draft.mcp ?? base.mcp,
      mcpServers: draft.mcpServers ?? base.mcpServers,
      maxTurns: draft.maxTurns ?? base.maxTurns,
      effort: draft.effort ?? base.effort,
      runs: draft.runs ?? base.runs,
      color: draft.color ?? base.color,
      sandbox: draft.sandbox ?? base.sandbox,
      writable: draft.writable ?? base.writable,
      output: draft.output ?? base.output,
      ops: [...base.ops, ...draft.ops],
    };
    done.set(name, result);
    return result;
  };
  const out = new Map<string, Inherited>();
  for (const name of drafts.keys()) {
    const r = visit(name, []);
    if (r) out.set(name, r);
  }
  return out;
}

/** A path with its links followed; one that is not there yet, from its nearest folder that is. */
async function realOrSame(p: string): Promise<string> {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; ) {
    try {
      return path.join(await fs.promises.realpath(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}
/** Folders whose files are the system's, not text: `/proc/self/environ` reads as a file of your environment. */
const SYSTEM_DIRS = ['/proc', '/sys', '/dev'];

interface SecretPathArgs {
  abs: string;
  home: string;
  /** The paths of the platform (`path.win32` in a test of Windows). */
  paths?: path.PlatformPath;
}

/**
 * Whether a path is one of SECRET_PATHS (`~/.ssh`, `~/.claude*\/.credentials.json`) or inside one: both with `/`
 * (`C:\Users\me` too), and in any case, as the file systems of Windows and macOS find them.
 */
function secretPath({ abs, home, paths = path }: SecretPathArgs): boolean {
  const slashed = (p: string): string => p.split(paths.sep).join('/');
  return SECRET_PATHS.some((p) => {
    const parts = p.replace(/^~(?=\/)/, () => slashed(home)).split('/');
    const re = new RegExp(`^${parts.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('/')}(/|$)`, 'i');
    return re.test(slashed(abs));
  });
}

interface InstructionFileProblemArgs {
  op: InstructionOp;
  workspace: string;
  home: string;
}

/**
 * Why an agent's instruction file may not be read, or null. Its text goes into the agent's system prompt, so a
 * project's config (a repo someone else wrote) names one inside the workspace, and a library one inside the library;
 * no config names a credential or a system file.
 */
async function instructionFileProblem({ op, workspace, home }: InstructionFileProblemArgs): Promise<string | null> {
  const file = op.file!;
  const real = await realOrSame(file);
  if (SYSTEM_DIRS.some((d) => within(real, d))) return `${file} is a system file, not instructions`;
  if (secretPath({ abs: real, home: await realOrSame(home) }) || secretPath({ abs: path.resolve(file), home })) return `${file} holds credentials, not instructions`;
  // A dotenv file anywhere: the agents may not read it (Claude Code's deny rules), so no config puts it into their prompt.
  if (ENV_FILE.test(path.basename(real)) || ENV_FILE.test(path.basename(file))) return `${file} is a dotenv file, which holds credentials, not instructions`;
  const root = op.layer === 'project' ? workspace : isLibraryLayer(op.layer) ? op.dir : null;
  if (root && !within(real, await realOrSame(root))) return `${file} is outside ${op.layer === 'project' ? 'the workspace' : `the library (${op.dir})`}: ${op.layer === 'project' ? "a project's config names instruction files in the workspace" : 'a library names instruction files in its own folder'}`;
  return null;
}

/** Files read for a config, by path: the text, or why it cannot be read. */
type FileTexts = ReadonlyMap<string, string | Error>;

interface ReadWhere {
  workspace: string;
  home?: string | undefined;
}

/** Reads the files instructions name. One no layer may name is not read: it counts as one that cannot be (an error for an agent that runs). */
async function readInstructionFiles(ops: readonly InstructionOp[], { workspace, home = os.homedir() }: ReadWhere): Promise<FileTexts> {
  const refused = new Map<string, Error>();
  for (const op of ops) {
    const problem = op.file !== undefined && !refused.has(op.file) ? await instructionFileProblem({ op, workspace, home }) : null;
    if (problem) refused.set(op.file!, new Error(problem));
  }
  const named = [...new Set(ops.flatMap((op) => (op.file !== undefined ? [op.file] : [])))];
  return new Map(await Promise.all(named.map(async (f): Promise<[string, string | Error]> => [f, refused.get(f) ?? (await readBounded(f).catch((e: Error) => e))])));
}

/** The subagent files the agents of these layers name (`file:`), read. */
function readSubagentFiles(layers: Layer[], where: ReadWhere): Promise<FileTexts> {
  return readInstructionFiles([...mergeLayers(layers).agents.values()].flatMap((d) => d.ops.filter((o) => o.subagent)), where);
}

export type { FileTexts };
export { defaultTools, subagentFields, resolveExtends, realOrSame, secretPath, instructionFileProblem, readInstructionFiles, readSubagentFiles };
