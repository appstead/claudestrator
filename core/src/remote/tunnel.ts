// The way in for the phone: Telegram opens a Mini App only from an https address, and the page server listens on the
// loopback. A tunnel program gives it one, the one you choose (`claudestrator.telegramTunnel`):
// - cloudflared: a Cloudflare quick tunnel, no account, a new address on each start;
// - ngrok: a free account (`ngrok config add-authtoken`), the account's address;
// - ssh: your own server. `ssh -R` forwards a port on the server's loopback to the page server, and a web server
//   there (Caddy, nginx) serves your https address from that port. The address is yours and stays the same.
// Cloudflare and ngrok end the TLS at their edge, so what goes through them is theirs to see; your server is yours.
import { spawn } from 'node:child_process';
import type { ServerTunnel, TunnelChoice } from '../wire';

/** The program as the tunnel runs it: its output by line, its end, a way to end it. */
interface TunnelProcess {
  onLine(fn: (line: string) => void): void;
  onExit(fn: (code: number | null) => void): void;
  kill(): void;
}

type Spawn = (command: string, args: readonly string[]) => TunnelProcess;

/** A tunnel program: how it is run for a port, where its output says the address, what went wrong, how to get it. */
interface TunnelKind {
  label: string;
  command: string;
  args(port: number): string[];
  url(line: string): string | null;
  /** An address known before it starts (your server's): it is the app's once the program kept running this long. */
  fixed?: { url: string; afterMs: number };
  /** The reason in a line that says it failed, or null for any other line. */
  error(line: string): string | null;
  install: string;
}

/** `key=value` and `key="quoted value"` of a logfmt line; an escaped line break (`\r\n`) reads as a space. */
const logfmt = (line: string, key: string): string | null => {
  const m = new RegExp(`(?:^|\\s)${key}=(?:"((?:[^"\\\\]|\\\\.)*)"|(\\S+))`).exec(line);
  if (!m) return null;
  if (m[1] === undefined) return m[2] ?? null;
  return m[1].replace(/\\(.)/g, (_, c: string) => (c === 'n' || c === 'r' || c === 't' ? ' ' : c)).replace(/\s+/g, ' ').trim();
};

/**
 * The address of a quick tunnel: the one in the box cloudflared prints once it has it (`|  https://x.trycloudflare.com  |`).
 * Not any address in its output: an error names Cloudflare's own API (https://api.trycloudflare.com), which is no tunnel.
 */
function quickTunnelUrl(line: string): string | null {
  const url = /\|\s+(https:\/\/[a-z0-9-]+\.trycloudflare\.com)\s+\|/.exec(line)?.[1] ?? null;
  return url && !url.startsWith('https://api.') ? url : null;
}

/** The tunnel services: a program each, with an address of theirs. */
const TUNNELS: Record<Exclude<TunnelChoice, 'ssh'>, TunnelKind> = {
  cloudflared: {
    label: 'cloudflared',
    command: 'cloudflared',
    args: (port) => ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
    url: (line) => quickTunnelUrl(line),
    error: (line) => (/\bERR\b/.test(line) ? line.replace(/^\S+\s+ERR\s+/, '').trim() : null),
    install: 'Install cloudflared to open the dashboard on your phone: brew install cloudflared (macOS), or see developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads',
  },
  ngrok: {
    label: 'ngrok',
    command: 'ngrok',
    args: (port) => ['http', `127.0.0.1:${port}`, '--log', 'stdout', '--log-format', 'logfmt'],
    url: (line) => (logfmt(line, 'msg') === 'started tunnel' ? logfmt(line, 'url') : null),
    error: (line) => (/^(eror|crit)$/.test(logfmt(line, 'lvl') ?? '') ? logfmt(line, 'err') ?? logfmt(line, 'msg') : null),
    install: 'Install ngrok to open the dashboard on your phone: brew install ngrok (macOS), or see ngrok.com/download; then sign in once with ngrok config add-authtoken <your token>',
  },
};

/** An SSH destination as `ssh` takes one: a host or a `~/.ssh/config` alias, with a user; never an option (`-o…`). */
const SSH_HOST = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9_][A-Za-z0-9._-]*$/;
/** Your server's address: https, a host name, no path. */
const SERVER_URL = /^https:\/\/[^/\s]+\/?$/;
/** How long `ssh -R` must keep running for its forward to count as up: it exits at once when the server refuses it. */
const SSH_SETTLE_MS = 3000;

/**
 * The tunnel to your own server, or why there is none yet: `ssh -N -R` with the forward bound to the server's
 * loopback, asking nothing (a key, not a password), and ending when the forward fails or the server stops answering.
 */
function serverTunnel(s: ServerTunnel): TunnelKind | string {
  if (!s.host || !SSH_HOST.test(s.host)) return 'Fill in your server’s SSH host (user@host, or a Host of ~/.ssh/config)';
  if (!SERVER_URL.test(s.url)) return 'Fill in your server’s address: https://, a host name, no path';
  return {
    label: `ssh to ${s.host}`,
    command: 'ssh',
    args: (port) => ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-R', `127.0.0.1:${s.port}:127.0.0.1:${port}`, '--', s.host],
    url: () => null,
    fixed: { url: s.url.replace(/\/$/, ''), afterMs: SSH_SETTLE_MS },
    // ssh prints only what went wrong ("Permission denied (publickey).", "remote port forwarding failed …").
    error: (line) => line.trim() || null,
    install: 'Your server is reached with ssh, which this computer does not have on its PATH',
  };
}

/** The tunnel the settings choose, or why there is none. */
function tunnelKind(choice: TunnelChoice, server: ServerTunnel): TunnelKind | string {
  return choice === 'ssh' ? serverTunnel(server) : TUNNELS[choice];
}

interface TunnelArgs {
  kind: TunnelKind;
  port: number;
  /** Where the program is; null when it is not installed. */
  find: (command: string) => Promise<string | null>;
  /** A new address, or null while there is none (it restarts). */
  onUrl: (url: string | null) => void;
  log: (level: 'info' | 'warn', message: string) => void;
  spawn?: Spawn;
  /** How long it waits before starting again, by how many times in a row it ended. */
  backoffMs?: readonly number[];
}

const BACKOFF_MS = [2000, 5000, 15_000, 60_000];

const nodeSpawn: Spawn = (command, args) => {
  const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lineFns: ((line: string) => void)[] = [];
  const read = (stream: NodeJS.ReadableStream): void => {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) lineFns.forEach((fn) => fn(line));
    });
  };
  read(child.stdout);
  read(child.stderr);
  return {
    onLine: (fn) => void lineFns.push(fn),
    onExit: (fn) => {
      child.on('exit', (code) => fn(code));
      child.on('error', () => fn(null));
    },
    kill: () => void child.kill(),
  };
};

class Tunnel {
  readonly #a: TunnelArgs;
  readonly kind: TunnelKind;
  #proc: TunnelProcess | null = null;
  #timer: NodeJS.Timeout | undefined;
  #fails = 0;
  #disposed = false;
  url: string | null = null;

  constructor(args: TunnelArgs) {
    this.#a = args;
    this.kind = args.kind;
    void this.#start();
  }

  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#timer);
    this.#proc?.kill();
    this.#proc = null;
  }

  async #start(): Promise<void> {
    const { kind } = this.#a;
    const command = await this.#a.find(kind.command);
    if (this.#disposed) return;
    if (!command) return this.#a.log('warn', kind.install);
    const proc = (this.#a.spawn ?? nodeSpawn)(command, kind.args(this.#a.port));
    this.#proc = proc;
    /** What it last said went wrong: told when it ends. */
    let error: string | null = null;
    // Your server's address is known: it is the app's once the forward holds.
    const settled = kind.fixed
      ? setTimeout(() => {
          if (this.#proc !== proc || !kind.fixed) return;
          this.url = kind.fixed.url;
          this.#fails = 0;
          this.#a.onUrl(kind.fixed.url);
        }, kind.fixed.afterMs)
      : undefined;
    settled?.unref?.();
    proc.onLine((line) => {
      error = kind.error(line) ?? error;
      const url = kind.url(line);
      if (!url || url === this.url) return;
      this.url = url;
      this.#fails = 0;
      this.#a.onUrl(url);
    });
    proc.onExit((code) => {
      clearTimeout(settled);
      if (this.#proc !== proc) return;
      this.#proc = null;
      if (this.#disposed) return;
      if (this.url) {
        this.url = null;
        this.#a.onUrl(null);
      }
      const backoff = this.#a.backoffMs ?? BACKOFF_MS;
      const wait = backoff[Math.min(this.#fails, backoff.length - 1)]!;
      if (this.#fails === 0) this.#a.log('warn', `The tunnel to your phone ended (${kind.label} exited${code === null ? '' : ` with ${code}`}${error ? `: ${error}` : ''}); it starts again`);
      this.#fails++;
      this.#timer = setTimeout(() => void this.#start(), wait);
      this.#timer.unref?.();
    });
  }
}

export type { TunnelProcess, TunnelArgs, TunnelKind, Spawn };
export { Tunnel, TUNNELS, tunnelKind, serverTunnel, SSH_HOST, SERVER_URL };
