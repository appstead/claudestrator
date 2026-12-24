// The machine that takes a task, reached over ssh: its own `claudestrator` takes the archive in (`handoff receive`) or
// says whether it came (`handoff settle`). The archive travels as a tar stream on ssh's stdin and is unpacked in a
// folder of the machine's own that is gone afterwards. What comes back is read as what it is, something from outside.
// An answer that is not understood is an error, never a refusal: the task may have come in, and the sender then asks.
import { execFile, spawn } from 'child_process';
import type { Readable } from 'stream';
import { HANDOFF_BLOCK_CODES, type HandoffBlock } from './handoff-check';
import type { ImportResult } from './handoff-import';
import type { Receiver } from './handoff-send';
import { SSH_OPTIONS, remotePath, shq, type MachineConfig, type Ssh } from './machines';

/** How ssh is run with a stream on its stdin; tests pass a fake. */
export interface Pipe {
  run(args: { host: string; command: string; stdin: Readable; timeoutMs: number }): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

/** A tar of a folder's contents, as a stream; its end says whether tar did its part. */
export interface Tarred {
  stream: Readable;
  /** Resolves once tar has ended, rejects if it failed; one that was stopped did not. */
  done: Promise<void>;
  /** Ends a tar nobody reads any more: it would wait for ever to write the rest. */
  stop(): void;
}

export function tarOf(dir: string): Tarred {
  // macOS's tar writes `._name` files for extended attributes: files the manifest does not list, which the other side refuses.
  const child = spawn('tar', ['-c', '-C', dir, '.'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
  let stderr = '';
  let stopped = false;
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    // One that failed just before it was stopped has an exit code of its own: that is still said.
    child.on('exit', (code) => (code === 0 || (code === null && stopped) ? resolve() : reject(new Error(`tar failed (${code}): ${stderr.trim()}`))));
  });
  const stop = (): void => {
    stopped = true;
    child.kill();
  };
  return { stream: child.stdout, done, stop };
}

export function sshPipe(): Pipe {
  return {
    run: ({ host, command, stdin, timeoutMs }) =>
      new Promise((resolve) => {
        const child = execFile('ssh', [...SSH_OPTIONS, '--', host, command], { timeout: timeoutMs, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
          const code = e ? (typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : null) : 0;
          resolve({ code, stdout, stderr: stderr || (e && code === null ? e.message : '') });
        });
        stdin.pipe(child.stdin!);
        child.stdin!.on('error', () => undefined);
      }),
  };
}

/** The answer of `handoff receive --json`, narrowed; null when it is not one. */
export function parseImportResult(text: string): ImportResult | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim().split('\n').pop() ?? '');
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.ok === true) return typeof r.taskId === 'string' && typeof r.handoffId === 'string' && typeof r.already === 'boolean' ? { ok: true, taskId: r.taskId, handoffId: r.handoffId, already: r.already } : null;
  if (r.ok !== false || !Array.isArray(r.blocks)) return null;
  const blocks: HandoffBlock[] = [];
  for (const b of r.blocks as unknown[]) {
    if (typeof b !== 'object' || b === null) return null;
    const { code, message, repo } = b as Record<string, unknown>;
    if (typeof code !== 'string' || !(HANDOFF_BLOCK_CODES as readonly string[]).includes(code) || typeof message !== 'string' || (repo !== undefined && typeof repo !== 'string')) return null;
    blocks.push({ code: code as HandoffBlock['code'], message, ...(typeof repo === 'string' && { repo }) });
  }
  return blocks.length ? { ok: false, blocks } : null;
}

const RECEIVE_MS = 10 * 60_000;
const SETTLE_MS = 60_000;

export interface SshReceiverArgs {
  machine: MachineConfig;
  ssh: Ssh;
  pipe: Pipe;
  /** Tar of the archive folder; the real one by default. */
  tar?: (dir: string) => Tarred;
}

export function sshReceiver({ machine, ssh, pipe, tar = tarOf }: SshReceiverArgs): Receiver {
  const cli = remotePath(machine.cli);
  const ws = remotePath(machine.workspace);
  return {
    async send(archive) {
      const tarred = tar(archive);
      // The folder it is unpacked in is made and removed there; what it answers is the exit code of the receiving alone.
      const command = `d=$(mktemp -d) && tar -x -C "$d" && ${cli} handoff receive "$d" --json --workspace ${ws}; c=$?; rm -rf "$d"; exit $c`;
      // Whatever ended ssh (no route, a full disk there) says so itself: tar must not keep that waiting, nor speak for it.
      const run = pipe.run({ host: machine.ssh, command, stdin: tarred.stream, timeoutMs: RECEIVE_MS }).finally(() => tarred.stop());
      const [ran] = await Promise.all([run, tarred.done]);
      const answer = parseImportResult(ran.stdout);
      if (answer && (ran.code === 0 || ran.code === 1)) return answer;
      throw new Error(`${machine.name} gave no answer to the handoff (ssh ${ran.code ?? 'timed out'}): ${ran.stderr.trim().split('\n').pop() || ran.stdout.trim() || 'nothing'}`);
    },
    async settle({ taskId, handoffId }) {
      const ran = await ssh.run(machine.ssh, `${cli} handoff settle ${shq(taskId)} ${shq(handoffId)} --json --workspace ${ws}`, SETTLE_MS);
      let raw: unknown = null;
      try {
        raw = JSON.parse(ran.stdout.trim().split('\n').pop() ?? '');
      } catch {
        // said below
      }
      const received = typeof raw === 'object' && raw !== null ? (raw as { received?: unknown }).received : undefined;
      if (ran.code !== 0 || typeof received !== 'boolean') throw new Error(`${machine.name} did not say whether the task came in (ssh ${ran.code ?? 'timed out'}): ${ran.stderr.trim().split('\n').pop() || 'nothing'}`);
      return { received };
    },
  };
}
