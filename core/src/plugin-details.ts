// What a plugin of the catalog shows in its popup: its README with its pictures, its picture, and what its repository
// says of it (version, last change, license, stars). Read from its clone when it is installed, else from GitHub.
// Pictures come to the page as data: URIs, so no page needs to load anything from outside.
import * as fs from 'fs/promises';
import * as path from 'path';

import { exists } from './files';
import { git, machineRun, pluginsDir, sameRepo, gitInstallOf, type CatalogEntry, type Run } from './plugin-install';

/** How many pictures of a README come along, how large each may be, and all of them together. */
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGES_BYTES = 12 * 1024 * 1024;
/** How large a README is read. */
const MAX_README_BYTES = 512 * 1024;
const FETCH_MS = 10_000;

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
/** Where a picture of a README may be fetched from: GitHub's own hosts, nowhere else (no badge service, no address on your network). */
const PICTURE_HOSTS = new Set(['raw.githubusercontent.com', 'github.com', 'user-images.githubusercontent.com', 'private-user-images.githubusercontent.com', 'avatars.githubusercontent.com']);

interface GithubRepo {
  owner: string;
  name: string;
}

/** What the popup shows. */
interface PluginDetails {
  /** The repository's page, to open outside; null when it is not on GitHub. */
  web: string | null;
  publisher: string | null;
  icon: string | null;
  /** The README as Markdown, its pictures as `![alt](cs-img:N)` for `images[N]`; null when there is none to read. */
  readme: string | null;
  images: string[];
  version: string | null;
  /** When it last changed, as an ISO time. */
  updated: string | null;
  license: string | null;
  stars: number | null;
}

/** Where a README's relative pictures are: in the clone, or on GitHub at its newest commit. */
type Base = { dir: string } | { raw: string };

/** The owner and name of a repository on GitHub; null for one elsewhere. */
function githubRepo(repo: string): GithubRepo | null {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(repo);
  return m ? { owner: m[1]!, name: m[2]! } : null;
}

/** Text outside code blocks, changed by `fn`; a fence's lines stay as they are. */
function outsideCode(md: string, fn: (text: string) => string): string {
  return md
    .split(/(^```[\s\S]*?^```[^\n]*$)/m)
    .map((part, i) => (i % 2 === 1 ? part : fn(part)))
    .join('');
}

/**
 * A README as the page's Markdown renders it: the HTML a README carries (`<p align=center><img …></p>`, `<br>`) made
 * Markdown or taken out, and each picture (at most MAX_IMAGES) replaced by `cs-img:N`, its address in `sources[N]`.
 */
function readmeParts(md: string): { markdown: string; sources: string[] } {
  const sources: string[] = [];
  const attr = (tag: string, name: string): string | null => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined) ?? null;
  const markdown = outsideCode(md, (text) =>
    text
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<img\b[^>]*>/gi, (tag) => {
        const src = attr(tag, 'src');
        return src ? `\n\n![${(attr(tag, 'alt') ?? '').replace(/[[\]\n]/g, ' ')}](${src})\n\n` : '';
      })
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?[a-z][a-z0-9-]*\b[^>]*>/gi, '')
      // A picture that links somewhere is the picture.
      .replace(/\[(!\[[^\]\n]*\]\([^)\s]+(?:\s+"[^"]*")?\))\]\([^)\s]+\)/g, '$1')
      .replace(/!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, alt: string, src: string) => {
        let n = sources.indexOf(src);
        if (n < 0 && sources.length < MAX_IMAGES) n = sources.push(src) - 1;
        return n < 0 ? '' : `![${alt}](cs-img:${n})`;
      })
      .replace(/\n{3,}/g, '\n\n')
  );
  return { markdown: markdown.trim(), sources };
}

/** Where a picture of a README is: a file in the clone, an address on GitHub, or nowhere it may be read from. */
function resolvePicture(src: string, base: Base): { file: string } | { url: string } | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) {
    let url: URL;
    try {
      url = new URL(src.startsWith('//') ? `https:${src}` : src);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || !PICTURE_HOSTS.has(url.hostname)) return null;
    // A file's page on GitHub, as a README links its pictures: the file itself.
    const blob = /^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/.exec(url.pathname);
    if (url.hostname === 'github.com' && blob) return { url: `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}` };
    return { url: url.href };
  }
  const rel = src.replace(/^\.\//, '').split(/[?#]/)[0]!;
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return null;
  if ('dir' in base) return { file: path.join(base.dir, ...rel.split('/')) };
  return { url: new URL(rel, base.raw).href };
}

const mimeOf = (name: string): string | null => MIME[path.extname(name.split(/[?#]/)[0]!).toLowerCase()] ?? null;

/** A picture as a data: URI, or null when it is not one, too large, or cannot be read. */
async function pictureData({ where, fetch, budget }: { where: { file: string } | { url: string }; fetch: typeof globalThis.fetch; budget: { left: number } }): Promise<string | null> {
  try {
    let bytes: Buffer;
    let mime: string | null;
    if ('file' in where) {
      mime = mimeOf(where.file);
      const st = await fs.stat(where.file);
      if (!mime || !st.isFile() || st.size > MAX_IMAGE_BYTES || st.size > budget.left) return null;
      bytes = await fs.readFile(where.file);
    } else {
      const res = await fetch(where.url, { signal: AbortSignal.timeout(FETCH_MS) });
      if (!res.ok) return null;
      const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      // raw.githubusercontent.com serves pictures as what they are, and an .svg as text/plain: then its name says. Any
      // other type (a page, a script) is no picture, whatever its name.
      mime = Object.values(MIME).includes(type) ? type : type === 'text/plain' || type === 'application/octet-stream' ? mimeOf(where.url) : null;
      const length = Number(res.headers.get('content-length') ?? 0);
      if (!mime || length > MAX_IMAGE_BYTES || length > budget.left) return null;
      bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_IMAGE_BYTES || bytes.length > budget.left) return null;
    }
    budget.left -= bytes.length;
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

/** A text fetched, or null for anything but a 200 in time. */
async function fetchText({ url, fetch, headers }: { url: string; fetch: typeof globalThis.fetch; headers?: Record<string, string> }): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_MS), ...(headers && { headers }) });
    if (!res.ok) return null;
    const text = await res.text();
    return text.length > MAX_README_BYTES ? text.slice(0, MAX_README_BYTES) : text;
  } catch {
    return null;
  }
}

const readText = async (file: string): Promise<string | null> => {
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return null;
    const text = await fs.readFile(file, 'utf8');
    return text.length > MAX_README_BYTES ? text.slice(0, MAX_README_BYTES) : text;
  } catch {
    return null;
  }
};

const versionOf = (pkg: string | null): string | null => {
  try {
    const v = (JSON.parse(pkg ?? '') as { version?: unknown }).version;
    return typeof v === 'string' && v.length <= 40 ? v : null;
  } catch {
    return null;
  }
};

/** The clone of this plugin in ~/.claudestrator/plugins, when it is one of this repository; else null. */
async function cloneOf({ entry, run, home }: { entry: CatalogEntry; run: Run; home?: string }): Promise<string | null> {
  const dir = path.join(pluginsDir(home), entry.name);
  const g = await gitInstallOf({ file: path.join(dir, entry.library), run, ...(home !== undefined && { home }) });
  return g && sameRepo(g.repo, entry.repo) ? dir : null;
}

/** A plugin's picture as a data: URI, from its clone or from GitHub; null when it names none or it cannot be read. */
async function pluginIcon({ entry, fetch = globalThis.fetch, run = machineRun, home }: { entry: CatalogEntry; fetch?: typeof globalThis.fetch; run?: Run; home?: string }): Promise<string | null> {
  if (!entry.icon) return null;
  const dir = await cloneOf({ entry, run, ...(home !== undefined && { home }) });
  const gh = githubRepo(entry.repo);
  const base: Base | null = dir ? { dir } : gh ? { raw: `https://raw.githubusercontent.com/${gh.owner}/${gh.name}/HEAD/` } : null;
  const where = base && resolvePicture(entry.icon, base);
  return where ? pictureData({ where, fetch, budget: { left: MAX_IMAGE_BYTES } }) : null;
}

/** A plugin's picture from the folder it is used from, as a data: URI. */
async function folderIcon({ dir, icon }: { dir: string; icon: string }): Promise<string | null> {
  const where = resolvePicture(icon, { dir });
  return where && pictureData({ where, fetch: globalThis.fetch, budget: { left: MAX_IMAGE_BYTES } });
}

/** What a plugin of the catalog shows in its popup. Whatever cannot be read is null: the popup shows the rest. */
async function pluginDetails({ entry, fetch = globalThis.fetch, run = machineRun, home }: { entry: CatalogEntry; fetch?: typeof globalThis.fetch; run?: Run; home?: string }): Promise<PluginDetails> {
  const gh = githubRepo(entry.repo);
  const dir = await cloneOf({ entry, run, ...(home !== undefined && { home }) });
  const raw = gh && `https://raw.githubusercontent.com/${gh.owner}/${gh.name}/HEAD/`;
  const api = gh ? fetchText({ url: `https://api.github.com/repos/${gh.owner}/${gh.name}`, fetch, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'claudestrator' } }) : Promise.resolve(null);

  let readme: string | null = null;
  let pkg: string | null = null;
  let updated: string | null = null;
  let base: Base | null = null;
  if (dir) {
    base = { dir };
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const file = names.find((n) => /^readme\.md$/i.test(n));
    readme = file ? await readText(path.join(dir, file)) : null;
    pkg = (await exists(path.join(dir, 'package.json'))) ? await readText(path.join(dir, 'package.json')) : null;
    const r = await git({ run, cwd: dir, args: ['log', '-1', '--format=%cI'] });
    updated = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  } else if (raw) {
    base = { raw };
    [readme, pkg] = await Promise.all([fetchText({ url: `${raw}README.md`, fetch }), fetchText({ url: `${raw}package.json`, fetch })]);
  }

  let license: string | null = null;
  let stars: number | null = null;
  try {
    const repo = JSON.parse((await api) ?? 'null') as { pushed_at?: unknown; license?: { spdx_id?: unknown } | null; stargazers_count?: unknown } | null;
    if (repo) {
      if (typeof repo.pushed_at === 'string' && !updated) updated = repo.pushed_at;
      if (typeof repo.license?.spdx_id === 'string' && repo.license.spdx_id !== 'NOASSERTION') license = repo.license.spdx_id;
      if (typeof repo.stargazers_count === 'number') stars = repo.stargazers_count;
    }
  } catch {
    // GitHub's answer could not be read: the popup goes without it.
  }

  let images: string[] = [];
  let markdown: string | null = null;
  if (readme !== null && base) {
    const parts = readmeParts(readme);
    const budget = { left: MAX_IMAGES_BYTES };
    const b = base;
    images = await Promise.all(parts.sources.map(async (src) => {
      const where = resolvePicture(src, b);
      return (where && (await pictureData({ where, fetch, budget }))) ?? '';
    }));
    markdown = parts.markdown;
  }
  return {
    web: gh && `https://github.com/${gh.owner}/${gh.name}`,
    publisher: gh?.owner ?? null,
    icon: await pluginIcon({ entry, fetch, run, ...(home !== undefined && { home }) }),
    readme: markdown,
    images,
    version: versionOf(pkg),
    updated,
    license,
    stars,
  };
}

export type { PluginDetails };
export { folderIcon, githubRepo, readmeParts, resolvePicture, pluginIcon, pluginDetails };
