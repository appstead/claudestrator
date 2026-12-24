// What `find`, `rm` and a pattern reach, for the Bash guard (guard.ts): the names a `find` pattern matches, a recursive
// `rm`, a search that spares git metadata, and the protected paths a pattern in a path fits.
import * as path from 'path';
import { flagSet, optionValues } from './shell';
import { CASELESS, fold, localInstructions } from './guard-paths';

/** Tests that narrow what `find` matches. */
const FIND_TESTS = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-regex', '-iregex', '-type', '-newer', '-mtime', '-mmin', '-atime', '-ctime', '-size', '-empty', '-user', '-perm']);

/** Of a repository, what a find from its root must not match to delete: git's metadata and what keeps it a repository. */
const GIT_NAMES = ['.git', 'config', 'HEAD', 'index', 'objects', 'refs', 'hooks', 'packed-refs'];

/**
 * Whether a find from root matches only by -name or -path patterns that fit nothing of git's there (`-name
 * node_modules`, `-path '*.pyc'`), with no `!` or `-o` to turn them around.
 */
function sparesGit(args: string[], root: string): boolean {
  if (args.some((a) => ['!', '-not', '-o', '-or', ',', '-regex', '-iregex', '-lname', '-ilname'].includes(a))) return false;
  const gitPaths = GIT_NAMES.map((n) => `${root.replace(/\/+$/, '')}/.git${n === '.git' ? '' : `/${n}`}`);
  const tests = [
    ...optionValues(args, ['-name']).map((p) => ({ p, caseless: false, samples: GIT_NAMES })),
    ...optionValues(args, ['-iname']).map((p) => ({ p, caseless: true, samples: GIT_NAMES })),
    ...optionValues(args, ['-path', '-wholename']).map((p) => ({ p, caseless: false, samples: gitPaths })),
    ...optionValues(args, ['-ipath', '-iwholename']).map((p) => ({ p, caseless: true, samples: gitPaths })),
  ];
  return tests.length > 0 && tests.every(({ p, caseless, samples }) => !samples.some((s) => globMatches({ pattern: p, name: s, caseless })));
}

interface GlobMatchesArgs {
  pattern: string;
  name: string;
  caseless: boolean;
}

/** Whether a pattern of find's (`*`, `?`, `[…]`, a `\` escape; `*` also matches `/`) matches a name. */
function globMatches({ pattern, name, caseless }: GlobMatchesArgs): boolean {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    const close = c === '[' ? pattern.indexOf(']', i + 2) : -1;
    if (c === '*') re += re.endsWith('.*') ? '' : '.*';
    else if (c === '?') re += '.';
    else if (close !== -1) {
      re += `[${pattern.slice(i + 1, close).replace(/^!/, '^').replace(/[\\\]]/g, '\\$&')}]`;
      i = close;
    } else re += (c === '\\' ? (pattern[++i] ?? '') : c).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  try {
    return new RegExp(`^${re}$`, caseless || CASELESS ? 'is' : 's').test(name);
  } catch {
    return true;
  }
}

/** Whether a segment of a path the shell expands can be name: a `*`, `?` or `[…]` at its start does not match a dot. */
function segmentMatches(segment: string, name: string): boolean {
  if (!/[*?[]/.test(segment)) return fold(segment) === fold(name);
  return (segment.startsWith('.') || !name.startsWith('.')) && globMatches({ pattern: segment, name, caseless: CASELESS });
}

/**
 * What an agent must not write that a path with a pattern in it can stand for once the shell expands it
 * (`.gi[t]/config`): a path in git metadata, in one of `kept`, or a CLAUDE.local.md; that last not for a pattern that
 * fits any Markdown file (`*.md`). Empty for a path with no pattern.
 */
function patternReaches(abs: string, kept: string[]): string[] {
  if (!/[*?[]/.test(abs)) return [];
  const segments = abs.split(path.sep);
  const reached: string[] = [];
  const git = segments.findIndex((s) => segmentMatches(s, '.git'));
  if (git !== -1) reached.push([...segments.slice(0, git), '.git', ...segments.slice(git + 1)].join(path.sep));
  for (const root of kept) {
    const names = path.resolve(root).split(path.sep);
    if (!localInstructions(root) && names.length <= segments.length && names.every((name, i) => segmentMatches(segments[i]!, name))) reached.push([...names, ...segments.slice(names.length)].join(path.sep));
  }
  const last = segments[segments.length - 1]!;
  if (segmentMatches(last, 'CLAUDE.local.md') && !segmentMatches(last, 'README.md')) reached.push(path.join(path.dirname(abs), 'CLAUDE.local.md'));
  return reached;
}

/** Whether rm's options delete folders with what is in them (GNU's takes a long one by its start: `--rec`). */
function recursive(args: string[]): boolean {
  const flags = flagSet(args);
  return flags.has('-r') || flags.has('-R') || [...flags].some((f) => f.startsWith('--r') && '--recursive'.startsWith(f));
}

export { FIND_TESTS, globMatches, patternReaches, recursive, sparesGit };
