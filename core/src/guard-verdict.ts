// What the guard says about a command, and the one refusal several of its parts share.

type Verdict = { allow: true } | { allow: false; reason: string };

/** Where a command runs: a folder, or null after a `cd` the guard cannot follow (`cd $X`, `cd -`, `popd`, one in a loop). */
type Dir = string | null;

const allow: Verdict = { allow: true };
const deny = (reason: string): Verdict => ({ allow: false, reason });

/** A path the guard cannot place: relative to a folder it lost track of. */
const lost = (what: string): Verdict =>
  deny(`${what}: after a cd the guard cannot follow ($VAR, cd -, popd, a cd in a loop or an eval) it does not know which folder that is; give the whole path, or cd to a path first`);

export type { Dir, Verdict };
export { allow, deny, lost };
