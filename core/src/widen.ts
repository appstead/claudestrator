// What the sandbox opens for one task when an agent cannot make its change without it (`policy.autoWiden`): exact hosts,
// folders of known build caches and local ports, never your credentials, a wildcard or a host git pushes to.
import * as path from 'path';
import type { Config, OrchEvent, Policy, TaskState, Widening } from './types';

/** How often one task's sandbox is widened: an agent that keeps asking has a problem no setting solves. */
const MAX_WIDENINGS = 5;

/** A host by its full name: no wildcard, no address, no port. */
const HOST = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
/** Where a command that finds a token could write: these stay yours to open. */
const FORGES = ['github.com', 'gitlab.com', 'bitbucket.org'];

/** The caches build tools write outside a repo. Another folder may hold what your own programs run or read. */
const CACHES = ['~/.cache', '~/Library/Caches', '~/.npm/_cacache', '~/.gradle/caches', '~/.m2/repository', '~/go/pkg', '~/.cargo/registry', '~/.pnpm-store', '~/Library/pnpm/store'];
/** The two that hold every program's cache: only a folder in them, never the whole. */
const SHARED = new Set(['~/.cache', '~/Library/Caches']);

function hostAllowed(host: string): boolean {
  return HOST.test(host) && !FORGES.some((f) => host === f || host.endsWith(`.${f}`));
}

/** A folder as `~/…`, or null when it is none of the caches (or a pattern, which the sandbox would expand). */
function cacheFolder(folder: string, home: string): string | null {
  if (/[*?[\]{}]/.test(folder)) return null;
  const abs = path.resolve(home, folder.replace(/^~(?=$|[\\/])/, home));
  const tilde = `~/${path.relative(home, abs).split(path.sep).join('/')}`;
  return CACHES.some((c) => tilde.startsWith(`${c}/`) || (tilde === c && !SHARED.has(c))) ? tilde : null;
}

interface WideningArgs {
  needs: Widening;
  policy: Policy;
  home: string;
  events: readonly OrchEvent[];
}

/** What of `needs` may be opened and is not open yet; null when there is nothing, or it is yours to say. */
function wideningFor({ needs, policy, home, events }: WideningArgs): Widening | null {
  if (!policy.autoWiden || !policy.sandbox || events.filter((e) => e.type === 'sandbox_widened').length >= MAX_WIDENINGS) return null;
  const network = [...new Set(needs.network.map((h) => h.toLowerCase()))].filter((h) => hostAllowed(h) && !policy.network.includes(h));
  const writable = [...new Set(needs.writable.map((w) => cacheFolder(w, home)))].filter((w): w is string => w !== null && !policy.writable.includes(w));
  const localPorts = needs.localPorts && !policy.localPorts;
  return network.length || writable.length || localPorts ? { network, writable, localPorts } : null;
}

const mergeWidening = (a: Widening | undefined, b: Widening): Widening => ({
  network: [...new Set([...(a?.network ?? []), ...b.network])],
  writable: [...new Set([...(a?.writable ?? []), ...b.writable])],
  localPorts: Boolean(a?.localPorts) || b.localPorts,
});

/** The config as this task runs with it: what was opened for it on top of the policy, while the setting stays on. */
function widened(config: Config, { widened: w }: Pick<TaskState, 'widened'>): Config {
  if (!w || !config.policy.autoWiden) return config;
  return { ...config, policy: { ...config.policy, ...mergeWidening(config.policy, w) } };
}

/** `hosts a, b; folders ~/.cache/x; local ports`. */
function wideningText({ network, writable, localPorts }: Widening): string {
  return [network.length && `hosts ${network.join(', ')}`, writable.length && `folders ${writable.join(', ')}`, localPorts && 'local ports'].filter(Boolean).join('; ');
}

export { mergeWidening, widened, wideningFor, wideningText };
