// The guard's policy for git, gh and glab: what an agent may run of them. Commits, pushes and pull requests are Claudestrator's.
import * as path from 'path';
import { allow, deny } from './guard-verdict';
import type { Dir, Verdict } from './guard-verdict';
import type { GuardContext } from './guard';
import { flagSet, optionValues, plainWords, resolveIn } from './shell';

/** Where a command may write, as the guard decides it: the one check of its own that git's policy needs (`git apply --directory`). */
type WritesCheck = (args: { targets: string[]; cmd: string; dir: Dir }) => Verdict;

/**
 * Git's environment changes what a command does: GIT_EXTERNAL_DIFF or GIT_PAGER run a program, GIT_CONFIG_* is `-c`,
 * GIT_DIR points it at other metadata. An agent sets none of it, for a git command or for the shell's later ones
 * (`export GIT_…`), except harmless ones: no prompts, no locks, a pager that only prints.
 */
const GIT_ENV_OK = /^(GIT_TERMINAL_PROMPT|GIT_OPTIONAL_LOCKS|GIT_PAGER=(cat|less)?$|PAGER=(cat|less)?$)/;
const GIT_ENV = /^(GIT_[A-Z0-9_]*|PAGER)=/;
const DECLARES = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);

interface GitEnvRefusalArgs {
  cmd: string;
  /** Whether the command runs git or passes its environment on to commands it is given (a shell, `npm exec`), or there is none (`GIT_DIR=x` alone sets it for the shell's later ones). */
  runsGit: boolean;
  env: string[];
  args: string[];
}

function gitEnvRefusal({ cmd, runsGit, env, args }: GitEnvRefusalArgs): Verdict | null {
  const set = runsGit ? env : DECLARES.has(cmd) ? args.filter((a) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) : [];
  const bad = set.find((v) => GIT_ENV.test(v) && !GIT_ENV_OK.test(v));
  return bad ? deny(`agents do not set git's environment (${bad.split('=')[0]}); Claudestrator owns git`) : null;
}

/** Git's own commands. Anything else is an alias or an add-on, which the guard cannot see into. */
const GIT_COMMANDS = new Set<string>([
  'add', 'am', 'annotate', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bundle', 'cat-file', 'check-attr', 'check-ignore',
  'check-mailmap', 'check-ref-format', 'checkout', 'cherry', 'cherry-pick', 'clean', 'clone', 'commit', 'config', 'count-objects',
  'describe', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'difftool', 'fetch', 'filter-branch', 'for-each-ref', 'format-patch',
  'fsck', 'gc', 'grep', 'hash-object', 'help', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge', 'merge-base', 'merge-file',
  'merge-tree', 'mv', 'name-rev', 'notes', 'prune', 'pull', 'push', 'range-diff', 'read-tree', 'rebase', 'reflog', 'remote', 'repack',
  'replace', 'rerere', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'shortlog', 'show', 'show-branch', 'show-ref',
  'sparse-checkout', 'stash', 'status', 'submodule', 'switch', 'symbolic-ref', 'tag', 'update-index', 'update-ref', 'var',
  'verify-commit', 'verify-tag', 'version', 'whatchanged', 'worktree', 'write-tree', 'lfs',
]);

/** The subcommand a command is when it is one of git's own programs (`git-push`, `/usr/libexec/git-core/git-push`), else null. */
function gitProgram(cmd: string): string | null {
  const sub = cmd.startsWith('git-') ? cmd.slice(4) : '';
  return GIT_COMMANDS.has(sub) ? sub : null;
}

/** `git config` actions that only read; `get` and `list` are the newer syntax's, as its first word. */
const GIT_CONFIG_READS = new Set<string>(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '--list', '-l']);
/** `git config` actions that write, in either syntax. */
const GIT_CONFIG_WRITES = new Set<string>(['--add', '--replace-all', '--unset', '--unset-all', '--rename-section', '--remove-section', '--edit', '-e', 'set', 'unset', 'rename-section', 'remove-section', 'edit']);
/** `git config` options that take a value: `--comment get` is a comment, not the `get` action. */
const GIT_CONFIG_VALUED = ['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url'];

/**
 * Whether `git config` only reads: a read action and no write one, or the old syntax with a key alone (`git config
 * user.name`). `--show-scope`, `--show-origin`, `--name-only`, `-z`, `--type`, `--global`, `--file` only say how or where.
 */
function gitConfigReads(args: string[]): boolean {
  const flags = [...flagSet(args)];
  const words = plainWords(args, GIT_CONFIG_VALUED);
  if (flags.some((f) => GIT_CONFIG_WRITES.has(f)) || GIT_CONFIG_WRITES.has(words[0] ?? '')) return false;
  if (words[0] === 'get' || words[0] === 'list' || flags.some((f) => GIT_CONFIG_READS.has(f))) return true;
  return words.length === 1;
}

/** `git branch` options that make, move, delete a branch or set its upstream. */
const GIT_BRANCH_WRITES = new Set<string>(['-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description', '-t', '--track', '--no-track', '--create-reflog', '--recurse-submodules']);
/** Options that make `git branch` list, its words then being patterns (`--list 'feat/*'`, `--merged main`). */
const GIT_BRANCH_LISTS = ['-l', '--list', '-a', '--all', '-r', '--remotes', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at'];

/** Options that make `git tag` list, its words then being patterns (`-l 'v*'`), and those that only say how it lists. */
const GIT_TAG_LISTS = /^(-l|-n\d*|--list|--contains|--no-contains|--merged|--no-merged|--points-at)$/;
const GIT_TAG_SHOWS = /^(-i|--ignore-case|--sort|--format|--column|--no-column|--color|--omit-empty)$/;

/** Whether `git tag` only lists: with no name, or with an option that makes it list. An option of neither list may write one. */
function gitTagLists(args: string[]): boolean {
  // The value of an option is none (`--format -l v1` makes a tag).
  const options = args.filter((a, i) => a.startsWith('-') && !/^--(sort|format)$/.test(args[i - 1] ?? '')).map((a) => a.split('=')[0]!);
  if (!options.every((o) => GIT_TAG_LISTS.test(o) || GIT_TAG_SHOWS.test(o))) return false;
  return options.some((o) => GIT_TAG_LISTS.test(o)) || !plainWords(args, ['--sort', '--format']).length;
}

/** `git fetch` options that take a value. */
const GIT_FETCH_VALUED = ['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--negotiation-tip', '-o', '--server-option', '-j', '--jobs', '--filter', '--refmap', '--recurse-submodules-default'];

/** Git subcommands that change refs, the index or discard work: never an agent's business. */
const AGENT_GIT_WRITES = new Set<string>([
  'commit', 'push', 'pull', 'stash', 'reset', 'rebase', 'merge', 'switch', 'checkout', 'restore', 'cherry-pick',
  'revert', 'am', 'tag', 'worktree', 'clean', 'rm', 'mv', 'update-ref', 'filter-branch', 'filter-repo', 'notes', 'gc', 'prune',
]);

/**
 * What an agent may run of git: reading it, staging and applying a patch in its repo, fetching. Anything else
 * (symbolic-ref, bisect, update-index, submodule, clone, archive…) moves HEAD, hides changes from the commit or writes
 * outside the repo; with the sandbox off nothing else would stop it. `stash`, `worktree`, `reflog` and `lfs` only read.
 */
const AGENT_GIT = new Set<string>([
  'status', 'diff', 'log', 'show', 'blame', 'annotate', 'grep', 'ls-files', 'ls-tree', 'ls-remote', 'cat-file', 'rev-parse',
  'rev-list', 'describe', 'shortlog', 'show-ref', 'for-each-ref', 'name-rev', 'merge-base', 'diff-tree', 'diff-files',
  'diff-index', 'check-ignore', 'check-attr', 'check-mailmap', 'check-ref-format', 'count-objects', 'version', 'help', 'var',
  'whatchanged', 'range-diff', 'cherry', 'show-branch', 'branch', 'remote', 'config', 'add', 'apply', 'fetch', 'fsck',
  'stash', 'worktree', 'reflog', 'lfs',
]);
const AGENT_GIT_READ_ONLY: Record<string, string[]> = { stash: ['list', 'show'], worktree: ['list'], reflog: ['show'], lfs: ['ls-files', 'status', 'env', 'version'] };
/** Long options that run a program or write a file: `--upload-pack=cmd`, `--output=<file>`, `--open-files-in-pager=cmd`. */
const AGENT_GIT_LONG_OPTIONS = ['--upload-pack', '--receive-pack', '--exec', '--output', '--open-files-in-pager', '--ext-diff'];

/**
 * The option of an agent's git command that runs a program or writes a file, or undefined. Git takes any unambiguous
 * prefix of a long option (`--upl=cmd` is `--upload-pack=cmd`, `--outpu=f` is `--output=f`), so every prefix of a
 * forbidden name is refused, not only the whole name (an ambiguous one is an error in git anyway). `grep -O<cmd>`
 * is the short one, alone or at the end of a cluster (`-nOsh`).
 */
function agentGitOption(args: string[], sub: string | undefined): string | undefined {
  return args.find((a) => {
    if (a.startsWith('--')) {
      const name = a.split('=')[0]!;
      return name.length > 2 && AGENT_GIT_LONG_OPTIONS.some((long) => long.startsWith(name));
    }
    return /^-O/.test(a) || (sub === 'grep' && /^-[A-Za-z]+O/.test(a));
  });
}

async function checkGit({ all, cwd, ctx, writes: checkWrites }: { all: string[]; cwd: Dir; ctx: GuardContext; writes: WritesCheck }): Promise<Verdict> {
  let dir = cwd;
  let i = 0;
  while (i < all.length && all[i]!.startsWith('-')) {
    const opt = all[i];
    if (opt === '-C') {
      dir = resolveIn({ dir, p: all[i + 1] ?? '.', ctx });
      i += 2;
    } else if (opt === '-c' || opt === '--git-dir' || opt === '--work-tree') i += 2;
    else i++;
  }
  const [sub, ...args] = all.slice(i);
  const flags = flagSet(args);

  // `-c alias.x=…` or `-c core.hooksPath=…` would change what a later command does.
  if (all.slice(0, i).some((o) => o === '-c' || o === '--config-env' || o.startsWith('--config-env=') || o === '--exec-path' || o.startsWith('--exec-path='))) {
    return deny('agents do not override git config (-c); Claudestrator owns git');
  }
  // Another repository's metadata, or a work tree elsewhere: what the guard reads of the folder is no longer what git uses.
  if (all.slice(0, i).some((o) => /^--(git-dir|work-tree)(=|$)/.test(o))) return deny('agents do not point git at other metadata or another work tree (--git-dir, --work-tree); run it in the repository, with -C');
  if (sub && !GIT_COMMANDS.has(sub)) return deny(`git ${sub} is not a git command an agent may run (aliases are not allowed)`);
  if (sub && !AGENT_GIT.has(sub) && !AGENT_GIT_WRITES.has(sub)) return deny(`agents do not run git ${sub}; they read git, stage and apply patches, and Claudestrator owns the rest`);
  const readOnly = sub ? AGENT_GIT_READ_ONLY[sub] : undefined;
  if (readOnly && sub !== 'stash' && sub !== 'worktree' && args[0] !== undefined && !args[0].startsWith('-') && !readOnly.includes(args[0])) return deny(`agents only read with git ${sub} (${readOnly.join(', ')})`);
  const option = agentGitOption(args, sub);
  if (option) return deny(`git ${sub} ${option.split('=')[0]} runs a program or writes a file; redirect the output instead`);
  if (sub === 'config' && !gitConfigReads(args)) return deny('agents only read git config (--get, --list, get, list, or a key alone); Claudestrator owns git');
  const action = sub === 'remote' ? plainWords(args, [])[0] : undefined;
  if (action !== undefined && action !== 'show' && action !== 'get-url') return deny('agents do not change git remotes');
  if (sub === 'branch') {
    const branchFlags = [...flags];
    if (branchFlags.some((f) => GIT_BRANCH_WRITES.has(f)) || (plainWords(args, ['--sort', '--format', '--points-at']).length > 0 && !branchFlags.some((f) => GIT_BRANCH_LISTS.includes(f)))) {
      return deny('agents do not create, rename or delete branches, or set their upstream; Claudestrator owns git');
    }
  }
  // `git apply` writes where the patch says, from the folder it runs in (into .git, run there), under --directory, and
  // with --unsafe-paths outside the repository too.
  if (sub === 'apply' && flags.has('--unsafe-paths')) return deny('git apply --unsafe-paths writes outside the repository; apply the patch inside it');
  if (sub === 'apply') {
    const looks = ['--check', '--stat', '--numstat', '--summary'].some((f) => flags.has(f)) && !flags.has('--apply');
    const writes = checkWrites({ targets: [...(looks ? [] : ['x']), ...optionValues(args, ['--directory']).map((d) => path.join(d, 'x'))], cmd: 'git apply', dir });
    if (!writes.allow) return writes;
  }
  // A refspec with a destination (`main:main`, `+sha:refs/heads/main`) writes that local ref; from stdin, any.
  if (sub === 'fetch' && (flags.has('--stdin') || [...plainWords(args, GIT_FETCH_VALUED).slice(1), ...optionValues(args, ['--refmap'])].some((r) => r.includes(':')))) {
    return deny('git fetch into a local branch (a refspec with :) is not allowed: fetch without one; Claudestrator owns git');
  }
  // Commits, branches, pushes and what discards work (reset, clean, checkout .) are Claudestrator's, never an agent's.
  if (sub === 'tag' && gitTagLists(args)) return allow;
  if (sub && AGENT_GIT_WRITES.has(sub) && !(AGENT_GIT_READ_ONLY[sub] || []).includes(args[0] ?? '')) return deny(`agents do not run git ${sub}; Claudestrator owns git (commits, branches, pushes)`);
  return allow;
}

/** The first two words of a gh or glab command, its group and action, past the repository it names (`gh -R o/r pr view 5`). */
function groupAndAction(all: string[]): string[] {
  const words: string[] = [];
  for (let i = 0; i < all.length && words.length < 2; i++) {
    const a = all[i]!;
    if (a === '-R' || a === '--repo') i++;
    else if (!/^(-R|--repo=)/.test(a)) words.push(a);
  }
  return words;
}

/** gh actions an agent may use, for reading only. */
const AGENT_GH_READ = new Set<string>(['view', 'list', 'diff', 'checks', 'status']);

function checkGh(all: string[]): Verdict {
  const [group, action] = groupAndAction(all);
  // `gh auth status --show-token` and `gh auth token` print the token: no gh auth at all, whatever reads.
  if (group === 'auth' || all.some((a) => a.startsWith('--show-token'))) return deny('agents do not use gh auth: it can print your GitHub token');
  if (group !== 'api' && !AGENT_GH_READ.has(action ?? '')) return deny(`agents only read with gh (view, list, diff, checks, status); gh ${group} ${action ?? ''} is the orchestrator's`);
  if (group === 'api' && ghApiWrites(all)) return deny('agents only read with gh api (GET)');
  if (group === 'api' && all.some((a) => /\/merges?(\b|$)/.test(a) && a.includes('/'))) return deny('merging PRs is for humans');
  return allow;
}

/** glab actions an agent may use, for reading only (`ci trace` prints a job's log). */
const AGENT_GLAB_READ = new Set<string>(['view', 'list', 'diff', 'status', 'trace']);

/**
 * GitLab's CLI, as gh: agents only read (merge requests, issues, pipelines), never sign in or read glab's config (it
 * holds the token), and do not merge through its API.
 */
function checkGlab(all: string[]): Verdict {
  const [group, action] = groupAndAction(all);
  if (group === 'auth' || group === 'config' || group === 'token') return deny(`agents do not use glab ${group}: it can print your GitLab token`);
  if (group !== 'api' && !AGENT_GLAB_READ.has(action ?? '')) return deny(`agents only read with glab (view, list, diff, status); glab ${group ?? ''} ${action ?? ''} is the orchestrator's`);
  if (group === 'api' && ghApiWrites(all)) return deny('agents only read with glab api (GET)');
  if (group === 'api' && all.some((a) => /\/merge_requests\/[^/\s]+\/merge(\b|$)/.test(a))) return deny('merging MRs is for humans');
  return allow;
}

/** Whether a `gh api` call changes something: a method other than GET, or fields / input (which make it a POST). */
/** gh api's and glab api's short flags that take a value: the rest of their cluster (`-XDELETE`, `-X=DELETE`) or the next argument. */
const API_SHORT_VALUE = new Set(['X', 'f', 'F', 'H', 'p', 'q', 't']);
/** Their long flags that take a value, as the next argument when it is not after `=`. */
const API_LONG_VALUE = new Set(['--method', '--field', '--raw-field', '--input', '--header', '--hostname', '--jq', '--template', '--preview', '--cache']);
const API_FIELDS = new Set(['f', 'F', '--field', '--raw-field', '--input']);

/**
 * Whether `gh api` (or `glab api`) writes, read as their flag parser (pflag) reads it: short flags cluster (`-iXDELETE`,
 * `-if title=x`), a value may follow `=` (`-X=DELETE`). An explicit method decides; without one, a field or an input
 * makes it a POST. A GraphQL call with a field is a write whatever the method: the query can be a mutation.
 */
function ghApiWrites(all: string[]): boolean {
  let method: string | undefined;
  let fields = false;
  const positional: string[] = [];
  const set = (flag: string, value: string | undefined): void => {
    if (flag === 'X' || flag === '--method') method = value ?? '';
    else if (API_FIELDS.has(flag)) fields = true;
  };
  for (let i = 1; i < all.length; i++) {
    const a = all[i]!;
    if (a === '--') {
      positional.push(...all.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const flag = eq < 0 ? a : a.slice(0, eq);
      set(flag, eq < 0 ? (API_LONG_VALUE.has(flag) ? all[++i] : undefined) : a.slice(eq + 1));
    } else if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if (!API_SHORT_VALUE.has(c)) continue;
        const rest = a.slice(j + 1);
        set(c, rest ? rest.replace(/^=/, '') : all[++i]);
        break;
      }
    } else positional.push(a);
  }
  if (positional[0] === 'graphql' && fields) return true;
  if (method !== undefined) return method.toUpperCase() !== 'GET';
  return fields;
}

const AI_CREDIT = /co-authored-by:[^\n]*(claude|anthropic|copilot|cursor|openai|codex|gemini)|generated (with|by)[^\n]*(claude|\bai\b)|claude\.com\/claude-code|🤖/i;

export { AI_CREDIT, checkGh, checkGit, checkGlab, gitEnvRefusal, gitProgram };
