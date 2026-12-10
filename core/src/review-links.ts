// Reviews of several pull requests started at once, from their links (a plugin's card on the Plugins page): a task for
// each, as the composer would start it. One that cannot start says why and leaves the others to.
import { classifyInput } from './intake';
import { prRef } from './forge';
import type { ComposerArgs, ReviewStart, Started } from './wire';

/** The most reviews started at once: each is a task that spends, and a pasted page may hold any number of links. */
const MAX_REVIEWS = 20;

/** The links in what was pasted: one a line, or between spaces or commas, without the punctuation around them. */
const linksIn = (text: string): string[] => text.split(/[\s,;]+/).map((w) => w.replace(/^[<([]+|[>)\].]+$/g, '')).filter(Boolean);

interface StartReviewsArgs {
  text: string;
  scenario: string;
  /** Leaves be a pull request this scenario reviews now, or reviewed at the commit it is at. */
  once: boolean;
  start: (args: ComposerArgs) => Promise<Started>;
}

/** Starts this scenario on every pull request `text` links to, each once, one after another: what became of each. */
async function startReviews({ text, scenario, once, start }: StartReviewsArgs): Promise<ReviewStart[]> {
  const found = new Map<string, { link: string; ref?: string }>();
  for (const link of linksIn(text)) {
    const source = classifyInput(link);
    if (source.kind !== 'pr') found.set(link, { link });
    else {
      // The same one by another of its tabs, or in another case, is the same.
      const key = `${source.host}/${source.project}/${source.number}`.toLowerCase();
      if (!found.has(key)) found.set(key, { link, ref: prRef(source) });
    }
  }
  if (!found.size) throw new Error('Paste the link of a pull request');
  if (found.size > MAX_REVIEWS) throw new Error(`${found.size} links: start at most ${MAX_REVIEWS} reviews at once`);
  const out: ReviewStart[] = [];
  for (const { link, ref } of found.values()) {
    if (ref === undefined) {
      out.push({ link, error: 'not a link to a pull request' });
      continue;
    }
    try {
      out.push({ link, ref, started: await start({ text: link, scenario, ...(once && { once }) }) });
    } catch (e) {
      out.push({ link, ref, error: (e as Error).message });
    }
  }
  return out;
}

export { startReviews, MAX_REVIEWS };
