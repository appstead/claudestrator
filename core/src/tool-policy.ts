// The permission policy of an agent's tool calls, apart from the engine that asks you: the Bash guard, writes only
// inside the stage's repos, MCP servers and web tools only as the agent's tools name them. Pure but for the file
// system it reads (links, hard links, git metadata), so a test asks it directly.
import * as fs from 'fs';
import * as path from 'path';
import { protectedPaths } from './config';
import type { StateLayout } from './state';
import { exists, ownTempRoot } from './files';
import { guardBash, inGitMetadata, inside, outsideLabel } from './guard';
import { mcpServerAllowed, mcpToolAllowed } from './mcp';
import type { ToolCall } from './hookserver';
import type { Config, Step } from './types';

/** Claude Code's file tools that write. */
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/**
 * Tools that only read (or plan, or hand work to a subagent the guard sees too): never refused, never asked about.
 * What they may not read (credentials, dotenv files, other projects) is Claude Code's `Read(…)` deny rules
 * (sessionSettings), which hold for a link to such a file too since Claude Code 2.1.7 (CVE-2026-25724), older than
 * MIN_CLAUDE_VERSION.
 */
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'TodoWrite', 'Task', 'BashOutput', 'ToolSearch', 'Skill']);
/** Tools that reach any host from Claude Code itself, outside the sandbox's network rules: only for an agent whose tools name them. */
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch']);
/** Claude Code's own worktree tools make branches and worktrees outside the sandbox: Claudestrator owns git. */
const GIT_TOOLS = new Set(['EnterWorktree', 'ExitWorktree']);
/** MCP resources, read without an `mcp__` name: through the account's MCP servers, outside the sandbox. */
const MCP_RESOURCE_TOOLS = new Set(['ReadMcpResourceTool', 'ListMcpResourcesTool']);
/** The tool Claude Code adds for --json-schema: how an agent hands over its report's data, reaching nothing. */
const STRUCTURED_OUTPUT = 'StructuredOutput';

/**
 * MCP tools that only read, by the words of their name: it starts with a reading verb (getJiraIssue, search_code,
 * list_issues, read_file, Atlassian's discover) and no word of it writes (search_and_replace, getOrCreateIssue,
 * read_and_write_file are writes). Anything else an MCP server offers may change something outside the repos (merge
 * a PR, move an issue, write a file), and MCP servers run outside the sandbox, so an agent calls it only when its
 * `tools` name it. Nouns that look like verbs (get_merge_request, get_workflow_run, list_deploy_keys) still read.
 */
const MCP_READ_VERBS = new Set(['get', 'search', 'fetch', 'lookup', 'list', 'read', 'discover']);
const MCP_WRITE_WORDS = new Set(['create', 'update', 'upsert', 'delete', 'remove', 'replace', 'write', 'edit', 'set', 'add', 'insert', 'modify', 'move', 'rename', 'transition', 'assign', 'approve', 'close', 'drop', 'truncate', 'revoke', 'grant', 'invite', 'cancel', 'restart', 'kill', 'enable', 'disable', 'reset', 'save', 'mutate', 'transfer', 'send', 'upload', 'publish', 'apply', 'put', 'execute']);
const MCP_READ_TOOLS = new Set(['executeRead', 'atlassianUserInfo']);

/** The words of a tool name: `getOrCreate_issue-v2` → get, or, create, issue, v2. */
const nameWords = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_.-]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);

function mcpReads(action: string): boolean {
  if (MCP_READ_TOOLS.has(action)) return true;
  const words = nameWords(action);
  return MCP_READ_VERBS.has(words[0] ?? '') && !words.some((w) => MCP_WRITE_WORDS.has(w));
}

/** A site's host: `https://acme.atlassian.net/wiki` → `acme.atlassian.net`. */
const hostOf = (site: string): string => site.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0]!.replace(/^[^@]*@/, '').replace(/:\d+$/, '').toLowerCase();

/** What a host check says of an input it cannot read through: never an allowed host. */
const TOO_DEEP = '(an input nested too deep to check)';
const LOCAL_FILES = 'file:// (your files, outside the sandbox)';

/** Every string of a tool call's input, however deep; past 32 levels, a marker for what was not read. */
const allStrings = (v: unknown, depth = 0): string[] =>
  typeof v === 'string' ? [v] : v && typeof v === 'object' ? (depth >= 32 ? [TOO_DEEP] : Object.values(v).flatMap((x) => allStrings(x, depth + 1))) : [];

/**
 * The host a web address goes to, as a fetch would read it (WHATWG URL): a backslash is a slash there, so
 * `https://evil.com\@acme.atlassian.net/` goes to evil.com, and `https:/evil.com` to evil.com too. `file:` addresses
 * read your files.
 */
function addressHost(address: string): string {
  const norm = address.replace(/\\/g, '/');
  try {
    const url = new URL(norm.startsWith('//') ? `https:${norm}` : norm);
    if (url.protocol === 'file:') return LOCAL_FILES;
    return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return hostOf(norm) || address;
  }
}

/** The hosts of the web addresses in a tool call's input: with any scheme and slashes, or none (`//evil.com/x`). */
const urlHosts = (input: unknown): string[] =>
  [
    ...new Set(
      allStrings(input).flatMap((v) =>
        v === TOO_DEEP
          ? [TOO_DEEP]
          : [...v.matchAll(/\b(?:https?|wss?|ftp|file):[\\/]*[^\s"'<>]*|(?<![\w:/\\])\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'<>]*/gi)].map((m) => addressHost(m[0]))
      )
    ),
  ].filter(Boolean);

/** Whether a host is one of `policy.network`'s patterns: `npm.acme.corp`, `*.acme.corp`, or `*` for any. */
const hostAllowed = (host: string, patterns: string[]): boolean =>
  patterns.some((p) => {
    const q = hostOf(p);
    return q === '*' || q === host || (q.startsWith('*.') && host.endsWith(q.slice(1)));
  });

/**
 * The hosts an MCP read names that it may not: a server that fetches what it is given (a `fetch` or `get_url` tool)
 * reaches them from outside the sandbox, and an address with a ticket's or a repo's text in it is a way out for them.
 */
const strangeHosts = (input: unknown, allowed: string[]): string[] => urlHosts(input).filter((h) => h === TOO_DEEP || h === LOCAL_FILES || !hostAllowed(h, allowed));

/**
 * The tool's own name, after `mcp__<server>__`: all of it, as a tool's name may hold `__` itself (`mcp__srv__delete__list`
 * is `delete__list`, a delete, not `list`). A server's name has single underscores only (`claude_ai_Atlassian_MCP`).
 */
const mcpAction = (tool: string): string => /^mcp__.+?__(.*)$/s.exec(tool)?.[1] ?? '';

/** Whether a `tools` entry names an MCP tool, as Claude Code's rules do: the tool, `mcp__<server>`, or `mcp__<server>__*`. */
function mcpRuleCovers(rule: string, tool: string): boolean {
  if (rule === tool) return true;
  if (rule.endsWith('__*')) return tool.startsWith(rule.slice(0, -1));
  return /^mcp__[^*]+$/.test(rule) && rule.split('__').length === 2 && tool.startsWith(`${rule}__`);
}

/**
 * A path with its symlinks followed and, where the file system ignores case, the case it has on disk. A path that does
 * not exist yet is taken from its nearest existing folder, and a link whose target is not there yet from where it
 * points: a write through `src/cfg.json -> ../.claude/settings.local.json` creates that file. Asked on every tool call
 * that writes, so it never blocks the extension host.
 */
async function realPath(p: string, hops = 0): Promise<string> {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; ) {
    try {
      return path.join(await fs.promises.realpath(cur), ...rest);
    } catch {
      const link = hops < 40 ? await fs.promises.readlink(cur).catch(() => null) : null;
      if (link !== null) return path.join(await realPath(path.resolve(path.dirname(cur), link), hops + 1), ...rest);
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Whether `target` is `root` or inside it once symlinks are followed (a link in the repo to `~/.ssh` is outside it),
 * in any case where the file system ignores it (`.CLAUDE` that does not exist yet becomes `.claude` when written).
 */
async function realInside(root: string, target: string): Promise<boolean> {
  const [r, t] = await Promise.all([realPath(root), realPath(target)]);
  return inside(t, r);
}

/**
 * Claude Code's local instructions, which it loads in a repo (also from a subfolder): git-ignored, so no diff would show
 * what an agent planted there for the next session. `CLAUDE.md` is tracked: a change there is in the diff the reviewer
 * reads, and the question about the push names it.
 */
const LOCAL_INSTRUCTIONS = 'claude.local.md';
const isLocalInstructions = (file: string): boolean => path.basename(file).toLowerCase() === LOCAL_INSTRUCTIONS;

/** Whether some element passes an async test, and the elements that pass one. */
const someAsync = async <T>(xs: T[], test: (x: T) => Promise<boolean>): Promise<boolean> => (await Promise.all(xs.map(test))).some(Boolean);
const filterAsync = async <T>(xs: T[], test: (x: T) => Promise<boolean>): Promise<T[]> => {
  const keep = await Promise.all(xs.map(test));
  return xs.filter((_, i) => keep[i]);
};

/**
 * A field of a tool call's input that the policy reads (a command, a path, an address), when it is text. Claude Code
 * checks its own tools' inputs, but what reaches the hook is read for what it is: `String()` of a list would be a
 * command or a path other than the one the tool gets.
 */
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** A tool call's input as a question about it or a refusal shows it: what is cut says so. */
function summarizeInput(tool: string, input: Record<string, unknown>): unknown {
  if (!input || typeof input !== 'object') return input;
  // What is cut says so: a question about a command you see only part of must not read as the whole of it.
  const cut = (text: string): string => (text.length > 2000 ? `${text.slice(0, 2000)}…+${text.length - 2000} chars` : text);
  const description = text(input.description);
  if (tool === 'Bash') return { command: cut(text(input.command) ?? ''), ...(description && { description }) };
  if (WRITE_TOOLS.has(tool)) return { file_path: filePath(input) };
  const json = JSON.stringify(input);
  return json.length > 2000 ? { preview: cut(json) } : input;
}

/** Keeps a file tool's change to the repo's settings (`outside`) for the user; false when it cannot be read as one. */
/** A change of a file that runs outside the sandbox (`outside`: the root it is in), offered to the person instead: whether it was. */
interface ProposeArgs {
  outside: string;
  abs: string;
  tool: string;
  input: Record<string, unknown>;
}
type Propose = (args: ProposeArgs) => Promise<boolean>;

/** What a tool call is checked against: the step's agent and where it may write, as the step started. */
interface ToolCallCheck {
  workspace: string;
  layout: StateLayout;
  home?: string | undefined;
  step: Step;
  config: Config;
  call: ToolCall;
  writeRoots?: string[] | undefined;
  runsOutside?: string[] | undefined;
  webHosts?: string[] | undefined;
  propose?: Propose | undefined;
}

/**
 * The policy's answer to a tool call: refused with the reason, or allowed. `ask`: one you may be asked about ("Ask me");
 * a tool that only reads never is.
 */
type ToolVerdict = { allow: true; ask: boolean } | { allow: false; reason: string };

const refuse = (reason: string): ToolVerdict => ({ allow: false, reason });

/** Checks one tool call of an agent's session against the policy of its step. */
async function checkToolCall({ workspace, layout, home, step, config, call, writeRoots = [], runsOutside: checkouts = [], webHosts = [], propose }: ToolCallCheck): Promise<ToolVerdict> {
  const { tool, input } = call;
  // A plugin's backend runs outside the sandbox as Claude Code's settings do: what an agent writes there you allow first.
  const runsOutside = [...checkouts, ...config.pluginDirs];
  // StructuredOutput is how an agent hands over its report's data (--json-schema): nothing it reaches.
  if (READ_TOOLS.has(tool) || tool === STRUCTURED_OUTPUT) return { allow: true, ask: false };
  const cwd = writeRoots.length === 1 ? writeRoots[0]! : workspace;
  const protect = [...protectedPaths({ workspace, layout, config }), ownTempRoot()];
  // Commands the guard cannot read are not run: PowerShell's own syntax, and a Monitor that watches anything but a command.
  if (tool === 'PowerShell') return refuse('PowerShell commands are not read by the guard, and native Windows has no sandbox; agents run commands with Bash');
  if (GIT_TOOLS.has(tool)) return refuse(`${tool} makes branches and worktrees outside the sandbox; Claudestrator owns git`);
  if (tool === 'Bash' || tool === 'Monitor') {
    const command = text(input.command);
    if (command === null) return refuse(tool === 'Monitor' ? 'Monitor watches a command here, nothing else' : 'Bash runs a command given as text, nothing else');
    const d = await guardBash(command, {
      policy: config.policy,
      cwd: call.cwd && (await exists(call.cwd)) ? call.cwd : cwd,
      workspace,
      repoDirs: Object.values(config.repos).map((r) => path.resolve(workspace, r.path)),
      ...(home && { home }),
      writeRoots,
      protect,
      runsOutside,
      pluginDirs: config.pluginDirs,
      isRepoRoot: (dir) => exists(path.join(dir, '.git')),
      readFile: (f) => fs.promises.readFile(f, 'utf8').catch(() => null),
    });
    if (!d.allow) return refuse(d.reason);
  }
  if (WRITE_TOOLS.has(tool)) {
    const refused = await checkWrite({ tool, input, cwd, writeRoots, runsOutside, pluginDirs: config.pluginDirs, protect, step, propose });
    if (refused) return refuse(refused);
  }
  // Claude Code is started with the agent's tools; anything else reaching the hook is refused.
  const agent = config.agents[step.agent];
  if (!agent) return refuse(`the ${step.agent} agent is no longer in the config`);
  const named = (name: string): boolean => Boolean(agent.tools && agent.tools.some((t) => t === name || t.startsWith(`${name}(`)));
  if (WEB_TOOLS.has(tool) && !named(tool)) return refuse(`${tool} reaches any host, outside the sandbox; the ${step.agent} agent uses it only when its tools name it (tools: [${tool}])`);
  // `WebFetch(domain:docs.acme.com)` in the tools: that host (and its subdomains), not any. Claude Code is not asked,
  // since the guard's allow answers for it.
  if (tool === 'WebFetch' && agent.tools && !agent.tools.includes('WebFetch')) {
    const domains = agent.tools.flatMap((t) => (t.match(/^WebFetch\(domain:([^)]+)\)$/) || []).slice(1)).map((d) => d.toLowerCase());
    const host = addressHost(text(input.url) ?? '');
    if (!domains.some((d) => host === d || host.endsWith(`.${d}`))) return refuse(`WebFetch of ${host || 'that address'}: the ${step.agent} agent fetches only from ${domains.join(', ') || 'the domains its tools name'}`);
  }
  if (MCP_RESOURCE_TOOLS.has(tool)) {
    if (agent.mcp === false) return refuse(`${tool}: the ${step.agent} agent runs without MCP servers`);
    // Without a server named, it reads from every one: an agent with some servers only names one of them.
    const server = typeof input.server === 'string' ? input.server : '';
    if (agent.mcpServers && !(server && mcpServerAllowed(agent, server))) return refuse(`${tool}${server ? ` of ${server}` : ''}: the ${step.agent} agent uses only the MCP servers ${agent.mcpServers.join(', ')}${server ? '' : '; name one of them as the server'}`);
    const strange = strangeHosts(input, webHosts);
    if (strange.length) return refuse(`${tool} names ${strange.join(', ')}: an MCP server may fetch it, outside the sandbox. Add the host to policy.network`);
  }
  if (tool.startsWith('mcp__')) {
    if (agent.mcp === false) return refuse(`${tool}: the ${step.agent} agent runs without MCP servers`);
    if (!mcpToolAllowed(agent, tool)) return refuse(`${tool}: the ${step.agent} agent uses only the MCP servers ${(agent.mcpServers ?? []).join(', ')}`);
    const listed = Boolean(agent.tools && agent.tools.some((rule) => mcpRuleCovers(rule, tool)));
    if (!listed && !mcpReads(mcpAction(tool))) return refuse(`${tool} may change something outside the repos; the ${step.agent} agent calls it only when its tools name it (tools: [${tool}])`);
    const strange = listed ? [] : strangeHosts(input, webHosts);
    if (strange.length) return refuse(`${tool} names ${strange.join(', ')}: an MCP server may fetch it, outside the sandbox. Add the host to policy.network, or name the tool in the ${step.agent} agent's tools (tools: [${tool}])`);
  } else if (!agent.tools || !named(tool)) return refuse(`${tool} is not one of the ${step.agent} agent's tools`);
  return { allow: true, ask: true };
}

/** The file a file tool writes: its `file_path`, `notebook_path` or `path`, the first that is text; '' for none. */
const filePath = (input: Record<string, unknown>): string => text(input.file_path) || text(input.notebook_path) || text(input.path) || '';

/** Why a file tool's write is refused, or null: only inside the stage's repos, never git metadata, settings or a link out. */
interface CheckWriteArgs {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
  writeRoots: string[];
  runsOutside: string[];
  pluginDirs: readonly string[];
  protect: string[];
  step: Step;
  propose?: Propose | undefined;
}

async function checkWrite({ tool, input, cwd, writeRoots, runsOutside, pluginDirs, protect, step, propose }: CheckWriteArgs): Promise<string | null> {
  const target = filePath(input);
  if (!writeRoots.length) return `the ${step.agent} stage does not change files`;
  // Claude Code's file tools take an absolute path. Anything else (` /Users/me/.zshenv`, `~/.config/git/config`, a
  // relative one, none) could be read otherwise here than where Claude Code writes it.
  if (!path.isAbsolute(target) || target !== target.trim()) return `${tool} needs an absolute path, not ${JSON.stringify(target.slice(0, 200))}`;
  if (isLocalInstructions(target)) return `${tool} of ${target}: CLAUDE.local.md holds instructions the next agent's session loads, and it is git-ignored, so no diff shows a change; a change there is yours to make`;
  const abs = path.resolve(cwd, target);
  // A link in the repo (`ln -s .git/config cfg`) or a case the file system ignores (`.GIT`) leads there too.
  const real = await realPath(abs);
  if (inGitMetadata(abs) || inGitMetadata(real)) return `${tool} into git metadata (.git) is not allowed; Claudestrator owns git${inGitMetadata(abs) ? '' : ` (${target} leads to ${real})`}`;
  if (!(await someAsync(writeRoots, (root) => realInside(root, abs)))) return `${tool} outside ${writeRoots.join(', ')} is not allowed: this stage works only in ${step.repo || "the task's repos"}`;
  if (await someAsync(protect, (p) => realInside(p, abs))) return `${tool} of ${target}: Claudestrator's config and task state are not an agent's to change`;
  const outside = (await filterAsync(runsOutside, (h) => realInside(h, abs)))[0];
  if (outside) {
    // A change to the repo's settings made with a file tool is kept, and put to the user when the step ends.
    if (propose && (await propose({ outside, abs, tool, input }))) return `${tool} of ${target}: ${outsideLabel(outside, pluginDirs)} run outside the sandbox, so no agent writes them. Claudestrator keeps this change and puts it to the user when your step ends: go on with the rest of your work, do not make it another way, and name the file in your report`;
    return `${tool} of ${target}: ${outsideLabel(outside, pluginDirs)} run outside the sandbox (with your next git command, or in the next agent's session), so no agent changes them`;
  }
  // A hard link is the same file under another name, which no path above shows: .git/config, or another project's file.
  const st = await fs.promises.stat(abs).catch(() => null);
  if (st && st.isFile() && st.nlink > 1) return `${tool} of ${target}: the file has ${st.nlink} hard links, and writing it changes it under the other names too (git metadata or another project's files, say)`;
  // The checks above took time, and the agent's commands run meanwhile: a link swapped in the repo since the path was
  // first resolved would lead the write elsewhere. Resolved again as late as it can be, the path must lead to the
  // same file. (The write itself happens later, in Claude Code, and the sandbox is what holds then.)
  if ((await realPath(abs)) !== real) return `${tool} of ${target}: a link on its path changed while it was checked; try again`;
  return null;
}

export type { Propose, ToolCallCheck, ToolVerdict };
export { READ_TOOLS, checkToolCall, filterAsync, hostOf, mcpAction, mcpReads, realInside, realPath, strangeHosts, summarizeInput };
