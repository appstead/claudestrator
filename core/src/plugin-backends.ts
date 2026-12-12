// A plugin's backend: the program its manifest names, run with the host's Node from the plugin's folder, once you
// allowed exactly that program. It prints one JSON line, `{"port": n, "token": "…"}`, serves its pages on 127.0.0.1
// at that port, and stops when its stdin closes. One per plugin, started when a page of it is first opened.
import { spawn as nodeSpawn, type ChildProcessByStdio } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { Readable, Writable } from 'stream';

import type { PluginPageOpen } from './wire';

/** A plugin's program, as its manifest names it, and where its library file is. */
export interface BackendSpec {
  /** Its library.yaml (or the .yaml file listed): the plugin's identity. */
  file: string;
  plugin: string;
  script: string;
  args: readonly string[];
}

/** The programs you allowed, by library file: an approval covers exactly the program and arguments you saw. */
export interface BackendApprovals {
  allowed(spec: BackendSpec): Promise<boolean>;
  allow(spec: BackendSpec): Promise<void>;
}

const approvalKey = (s: BackendSpec): string => JSON.stringify([s.script, ...s.args]);

/** Approvals in a JSON file of the user's (`~/.claudestrator/plugin-backends.json`), written whole each time. */
export function fileApprovals(file: string): BackendApprovals {
  const read = async (): Promise<Record<string, string>> => {
    try {
      const v: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
    } catch {
      return {};
    }
  };
  return {
    allowed: async (s) => (await read())[s.file] === approvalKey(s),
    allow: async (s) => {
      const all = { ...(await read()), [s.file]: approvalKey(s) };
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      await fs.promises.rename(tmp, file);
    },
  };
}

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
  async open({ spec, page }: { spec: BackendSpec; page: string }): Promise<PluginPageOpen> {
    if (!(await this.#d.approvals.allowed(spec))) return { approve: { plugin: spec.plugin, dir: path.dirname(spec.file), script: spec.script, args: [...spec.args] } };
    const { port, token } = await this.#start(spec);
    return { url: `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}&embed=1&page=${encodeURIComponent(page)}` };
  }

  allow(spec: BackendSpec): Promise<void> {
    return this.#d.approvals.allow(spec);
  }

  async #start(spec: BackendSpec): Promise<{ port: number; token: string }> {
    const key = `${spec.file}\n${approvalKey(spec)}`;
    const running = this.#running.get(key);
    if (running) return running.ready;
    const env = await this.#d.env();
    // Two pages opened at once: the one that read its environment second takes the first one's backend.
    const raced = this.#running.get(key);
    if (raced) return raced.ready;
    const dir = path.dirname(spec.file);
    const script = path.resolve(dir, spec.script);
    // The manifest's check keeps the path inside; this keeps a link or an odd spelling from leading out of it.
    if (path.relative(dir, script).startsWith('..') || path.isAbsolute(path.relative(dir, script))) throw new Error(`${spec.plugin}: its backend ${spec.script} is outside its folder`);
    const child = nodeSpawn(this.#d.runtime.command, [script, ...spec.args], { cwd: dir, env: { ...process.env, ...this.#d.runtime.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const ready = new Promise<{ port: number; token: string }>((resolve, reject) => {
      let out = '';
      let err = '';
      const timer = setTimeout(() => fail(`it did not say where it listens within ${Math.round((this.#d.startMs ?? 20_000) / 1000)} s`), this.#d.startMs ?? 20_000);
      const fail = (why: string): void => {
        clearTimeout(timer);
        if (this.#running.get(key)?.child === child) this.#running.delete(key);
        child.kill();
        reject(new Error(`${spec.plugin}: its backend did not start: ${why}${err.trim() ? ` (${err.trim().split('\n').pop()})` : ''}`));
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
        err = (err + c.toString('utf8')).slice(-4000);
      });
      child.on('error', (e) => fail(e.message));
      // Gone, before or after it started: the next page opened starts it again.
      child.on('close', (code) => fail(`it exited with ${code ?? 'a signal'}`));
    });
    // Its stdin stays open while it runs: closing it is how it is told to stop.
    child.stdin.on('error', () => undefined);
    this.#running.set(key, { child, ready });
    return ready;
  }

  /** Stops every backend: its stdin closed, then a signal for one that does not listen. */
  dispose(): void {
    for (const { child } of this.#running.values()) {
      child.stdin.end();
      setTimeout(() => child.kill(), 2000).unref();
    }
    this.#running.clear();
  }
}
