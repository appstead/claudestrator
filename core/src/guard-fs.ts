// What `find` and `rm` reach, for the Bash guard (guard.ts): the names a `find` pattern matches, a recursive `rm`,
// and a search that spares git metadata.
import { flagSet, optionValues } from './shell';
import { CASELESS } from './guard-paths';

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
    if (c === '*') re += '.*';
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

/** Whether rm's options delete folders with what is in them. */
function recursive(args: string[]): boolean {
  const flags = flagSet(args);
  return flags.has('-r') || flags.has('-R') || flags.has('--recursive');
}

export { FIND_TESTS, globMatches, recursive, sparesGit };
