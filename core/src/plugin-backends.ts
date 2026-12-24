// A plugin's backend: the program its manifest names, run with the host's Node from the plugin's folder, once you
// allowed exactly that program. It prints one JSON line, `{"port": n, "token": "…"}`, serves its pages on 127.0.0.1
// at that port, and stops when its stdin closes. One per plugin, started when a page of it is first opened, or when it
// is asked what it has for you (plugin-news.ts).
import { spawn as nodeSpawn, type ChildProcessByStdio } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Readable, Writable } from 'stream';

import { writeReplacing } from './files';
import type { PluginPageOpen } from './wire';

/** A plugin's program, as its manifest names it, and where its library file is. */
export interface BackendSpec {
  /** Its library.yaml (or the .yaml file listed): the plugin's identity. */
  file: string;
  plugin: string;
  script: string;
  args: readonly string[];
}

/**
 * The programs you allowed, by library file: an approval covers exactly the program and arguments you saw, and the
 * script as it was then (its content, where its links lead, and its folder's package.json and lockfile).
 */
export interface BackendApprovals {
  allowed(spec: BackendSpec): Promise<boolean>;
  allow(spec: BackendSpec): Promise<void>;
}

const approvalKey = (s: BackendSpec): string => JSON.stringify([s.script, ...s.args]);

/** What a backend's folder holds beside its script that decides what it runs: what Node loads for it. */
const PACKAGE_FILES = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

/**
 * The script a backend runs, as it is on disk now: its real path, refused when a link leads it out of the plugin's
 * folder, and a digest of it and of its folder's package files. A change to any of them is a program you have not seen.
 */
export async function backendFingerprint(spec: BackendSpec): Promise<{ script: string; digest: string }> {
  const outside = (from: string, to: string): boolean => path.relative(from, to).startsWith('..') || path.isAbsolute(path.relative(from, to));
  if (outside(path.dirname(spec.file), path.resolve(path.dirname(spec.file), spec.script))) throw new Error(`${spec.plugin}: its backend ${spec.script} is outside its folder`);
  const dir = await fs.promises.realpath(path.dirname(spec.file));
  const script = await fs.promises.realpath(path.resolve(dir, spec.script));
  if (outside(dir, script)) throw new Error(`${spec.plugin}: its backend ${spec.script} leads outside its folder`);
  const rel = path.relative(dir, script);
  const hash = crypto.createHash('sha256').update(approvalKey(spec)).update('\0').update(rel).update('\0').update(await fs.promises.readFile(script));
  for (const name of PACKAGE_FILES) {
    const text = await fs.promises.readFile(path.join(dir, name)).catch(() => null);
    if (text) hash.update(`\0${name}\0`).update(text);
  }
  return { script, digest: hash.digest('hex') };
}

/**
 * Approvals in a JSON file of the user's (`~/.claudestrator/plugin-backends.json`), by library file: the digest of the
 * program allowed. Written whole, one write at a time in this process, under a name of its own each time.
 */
export function fileApprovals(file: string): BackendApprovals {
  const read = async (): Promise<Record<string, string>> => {
    try {
      const v: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
    } catch {
      return {};
    }
  };
  let queue: Promise<unknown> = Promise.resolve();
  const digestOf = (s: BackendSpec): Promise<string | null> => backendFingerprint(s).then((f) => f.digest, () => null);
  return {
    allowed: async (s) => {
      const digest = await digestOf(s);
      return digest !== null && (await read())[s.file] === digest;
    },
    allow: (s) => {
      const next = queue.then(async () => {
        const digest = await digestOf(s);
        if (digest === null) throw new Error(`${s.plugin}: its backend ${s.script} is not there, or leads outside its folder`);
        const all = { ...(await read()), [s.file]: digest };
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await writeReplacing(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      });
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

/** How long a backend may take to say what it has: it may ask GitHub or a server. */
const NEWS_MS = 30_000;

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

export interface PluginBackendsDeps {
  approvals: BackendApprovals;
  /** The Node that runs a backend (the host's own), and what it needs in its environment to run as Node. */
  runtime: { command: string; env: Readonly<Record<string, string>> };
  /** What a backend is told: the workspace (`CLAUDESTRATOR_WORKSPACE`), the command line (`CLAUDESTRATOR_CLI`). */
  env: () => Promise<Readonly<Record<string, string>>>;
  /** How long a backend may take to say where it listens. */
  startMs?: number;
}

interface Running {
  child: Child;
  /** The last of what it wrote to stderr. */
  log: string;
  ready: Promise<{ port: number; token: string }>;
}

/** The first line a backend prints: where it listens and its token. */
export function parseHello(line: string): { port: number; token: string } | null {
  try {
    const v: unknown = JSON.parse(line);
    if (v === null || typeof v !== 'object') return null;
    const { port, token } = v as { port?: unknown; token?: unknown };
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 && typeof token === 'string' && /^[\w-]{16,200}$/.test(token) ? { port, token } : null;
  } catch {
    return null;
  }
}

export class PluginBackends {
  readonly #d: PluginBackendsDeps;
  readonly #running = new Map<string, Running>();

  constructor(deps: PluginBackendsDeps) {
    this.#d = deps;
  }

  /** Where a page of the plugin is, its backend started if it is not running; what to allow first if you have not. */
  async open({ spec, page, item }: { spec: BackendSpec; page: string; item?: string | undefined }): Promise<PluginPageOpen> {
    if (!(await this.#d.approvals.allowed(spec))) return { approve: { plugin: spec.plugin, dir: path.dirname(spec.file), script: spec.script, args: [...spec.args] } };
    const { port, token } = await this.#start(spec);
    return { url: `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}&embed=1&bar=1&page=${encodeURIComponent(page)}${item ? `&item=${encodeURIComponent(item)}` : ''}` };
  }

  /** What the plugin's backend has for you, as it answers; null while you have not allowed it, or when it has none. */
  async news(spec: BackendSpec): Promise<unknown> {
    if (!(await this.#d.approvals.allowed(spec))) return null;
    const { port, token } = await this.#start(spec);
    const res = await fetch(`http://127.0.0.1:${port}/claudestrator/news`, { headers: { 'x-claudestrator-token': token }, signal: AbortSignal.timeout(NEWS_MS), redirect: 'error' });
    return res.ok ? ((await res.json()) as unknown) : null;
  }

  /** The end of what the plugin's running backend wrote to its log (stderr); empty when it does not run. */
  log(file: string): string {
    return [...this.#running].find(([key]) => key.startsWith(`${file}\n`))?.[1].log.trim() ?? '';
  }

  /** The library files of the plugins whose program runs. */
  running(): Set<string> {
    return new Set([...this.#running.keys()].map((key) => key.slice(0, key.indexOf('\n'))));
  }

  allow(spec: BackendSpec): Promise<void> {
    return this.#d.approvals.allow(spec);
  }

  async #start(spec: BackendSpec): Promise<{ port: number; token: string }> {
    // One per plugin and workspace: it was told the workspace when it started, and serves that one.
    const env = await this.#d.env();
    const plugin = `${spec.file}\n${approvalKey(spec)}\n`;
    const key = `${plugin}${env.CLAUDESTRATOR_WORKSPACE ?? ''}`;
    const running = this.#running.get(key);
    if (running) return running.ready;
    // The manifest's check keeps the path inside; its real path keeps a link from leading out of it, and is what runs.
    const { script } = await backendFingerprint(spec);
    // Two pages opened at once: the one that got here second takes the first one's backend.
    const raced = this.#running.get(key);
    if (raced) return raced.ready;
    // The one started for the folder this window had before stops: its pages would show that folder.
    for (const [k, r] of this.#running) {
      if (!k.startsWith(plugin)) continue;
      this.#running.delete(k);
      stop(r.child);
    }
    const dir = path.dirname(spec.file);
    const child = nodeSpawn(this.#d.runtime.command, [script, ...spec.args], { cwd: dir, env: { ...process.env, ...this.#d.runtime.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const made: Running = { child, log: '', ready: new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => fail(`it did not say where it listens within ${Math.round((this.#d.startMs ?? 20_000) / 1000)} s`), this.#d.startMs ?? 20_000);
      const fail = (why: string): void => {
        clearTimeout(timer);
        if (this.#running.get(key)?.child === child) this.#running.delete(key);
        child.kill();
        reject(new Error(`${spec.plugin}: its backend did not start: ${why}${made.log.trim() ? ` (${made.log.trim().split('\n').pop()})` : ''}`));
      };
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString('utf8');
        const nl = out.indexOf('\n');
        if (nl < 0) return;
        const hello = parseHello(out.slice(0, nl));
        if (!hello) return fail('its first line is not {"port", "token"}');
        clearTimeout(timer);
        child.stdout.removeAllListeners('data');
        child.stdout.resume();
        resolve(hello);
      });
      child.stderr.on('data', (c: Buffer) => {
        made.log = (made.log + c.toString('utf8')).slice(-20_000);
      });
      child.on('error', (e) => fail(e.message));
      // Gone, before or after it started: the next page opened starts it again.
      child.on('close', (code) => fail(`it exited with ${code ?? 'a signal'}`));
    }) };
    // Its stdin stays open while it runs: closing it is how it is told to stop.
    child.stdin.on('error', () => undefined);
    this.#running.set(key, made);
    return made.ready;
  }

  /** Stops every backend. */
  dispose(): void {
    for (const { child } of this.#running.values()) stop(child);
    this.#running.clear();
  }
}

/** Stops a backend: its stdin closed, then a signal for one that does not listen. */
function stop(child: Child): void {
  child.stdin.end();
  setTimeout(() => child.kill(), 2000).unref();
}
