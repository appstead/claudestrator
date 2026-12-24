// A unified diff of many files as a list of them: what a review's screen shows of the diff its reviewers read.
import type { ChangedFile, FilePatch } from './wire';

/** A longer patch of one file is a generated one: nobody reads it to its end on a screen. */
const MAX_PATCH = 400_000;

const cutPatch = (patch: string): FilePatch => ({ patch: patch.slice(0, MAX_PATCH), cut: patch.length > MAX_PATCH });

const unquote = (p: string): string => p.trim().replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '');

/** The files of a diff, each with its own part of it. A line of a file never starts with `diff --git`: a diff marks each. */
function splitPatch(diff: string): (ChangedFile & { patch: string })[] {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith('diff --git '))
    .map((patch) => {
      const at = patch.search(/^@@ /m);
      const head = at < 0 ? patch : patch.slice(0, at);
      const says = (re: RegExp) => re.exec(head)?.[1];
      const from = says(/^rename from (.+)$/m);
      const now = says(/^\+\+\+ (?!\/dev\/null)(.+)$/m) ?? says(/^rename to (.+)$/m) ?? says(/^--- (?!\/dev\/null)(.+)$/m);
      // One with no lines to show names its file only in the header, twice.
      const both = head.split('\n')[0]!.slice('diff --git '.length);
      const binary = /^(Binary files |GIT binary patch)/m.test(head);
      const count = (sign: string) => (at < 0 ? 0 : patch.slice(at).split('\n').filter((l) => l.startsWith(sign)).length);
      return {
        path: unquote(now ?? both.slice(Math.ceil(both.length / 2))),
        state: from ? 'renamed' : /^new file mode/m.test(head) ? 'new' : /^deleted file mode/m.test(head) ? 'deleted' : 'changed',
        ...(from && { from: unquote(from) }),
        added: binary ? null : count('+'),
        removed: binary ? null : count('-'),
        patch,
      };
    });
}

export { cutPatch, splitPatch };
