// Taking a task another machine offered this one (handoff-offer.ts), over this machine's own ssh link to it: the offer is
// read, its archive fetched into a folder here and taken in, and the other machine told how that went. Asked again after
// a lost link, a task that came in already is not fetched again: the other machine is only told.
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { receivedHere, type ImportResult } from './handoff-import';
import { HANDOFF_ID } from './handoff';
import { SSH_OPTIONS, remotePath, shq, type MachineConfig, type Ssh } from './machines';
import type { HandoffBlock } from './handoff-check';
import type { Offer } from './handoff-offer';
import type { StateLayout } from './state';

/** The machine with the offer, as this one reaches it; tests pass a fake. Each may throw when the link drops. */
export interface OfferLink {
  /** Its offer of the task, or null when there is none. */
  offer(taskId: string): Promise<Offer | null>;
  /** Unpacks the offer's archive into `into`, an empty folder here. */
  fetch(args: { taskId: string; into: string }): Promise<void>;
  /** Tells it whether the task came in here. */
  taken(args: { taskId: string; handoffId: string; received: boolean }): Promise<void>;
}

export type TakeResult =
  | { status: 'taken'; taskId: string; goesOn: boolean }
  /** This machine would not take it: it stays there, stopped. */
  | { status: 'refused'; blocks: HandoffBlock[] }
  /** There is no offer to this machine. */
  | { status: 'none'; reason: string };

export interface TakeArgs {
  taskId: string;
  link: OfferLink;
  /** This machine as the offer names it. */
  me: string;
  layout: StateLayout;
  /** Takes in an archive unpacked here: the import with this machine's checks. */
  receive: (archive: string) => Promise<ImportResult>;
}

export async function takeOffer({ taskId, link, me, layout, receive }: TakeArgs): Promise<TakeResult> {
  const offer = await link.offer(taskId);
  if (!offer) return { status: 'none', reason: `${taskId} is not offered to any machine` };
  if (offer.to !== me) return { status: 'none', reason: `${taskId} is offered to ${offer.to}, not to ${me}` };
  const { handoffId, goesOn } = offer;
  if (await receivedHere({ layout, taskId, handoffId })) {
    await link.taken({ taskId, handoffId, received: true });
    return { status: 'taken', taskId, goesOn };
  }
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cs-take-'));
  let answer: ImportResult;
  try {
    await link.fetch({ taskId, into: folder });
    answer = await receive(folder);
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
  await link.taken({ taskId, handoffId, received: answer.ok });
  return answer.ok ? { status: 'taken', taskId, goesOn } : { status: 'refused', blocks: answer.blocks };
}

const OFFER_MS = 60_000;
const FETCH_MS = 10 * 60_000;

/** The answer of `handoff offer --json`, narrowed: an offer, null, or not an answer at all. */
export function parseOfferAnswer(text: string): { offer: Offer | null } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim().split('\n').pop() ?? '');
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || !('offer' in raw)) return null;
  const o = (raw as { offer: unknown }).offer;
  if (o === null) return { offer: null };
  if (typeof o !== 'object') return null;
  const { handoffId, to, goesOn, at } = o as Record<string, unknown>;
  if (typeof handoffId !== 'string' || !HANDOFF_ID.test(handoffId) || typeof to !== 'string' || typeof goesOn !== 'boolean' || typeof at !== 'string') return null;
  return { offer: { handoffId, to, goesOn, at } };
}

/** `ssh host command | tar -x -C into`: it ends once both have, and says whether both did their part. */
async function sshUntar({ host, command, into }: { host: string; command: string; into: string }): Promise<void> {
  const ssh = spawn('ssh', [...SSH_OPTIONS, '--', host, command], { stdio: ['ignore', 'pipe', 'pipe'] });
  const tar = spawn('tar', ['-x', '-C', into], { stdio: ['pipe', 'ignore', 'pipe'] });
  let said = '';
  const note = (d: Buffer): void => void (said = (said + d.toString()).slice(-2000));
  ssh.stderr.on('data', note);
  tar.stderr.on('data', note);
  ssh.stdout.pipe(tar.stdin);
  tar.stdin.on('error', () => undefined);
  const ended = (child: ReturnType<typeof spawn>): Promise<number | null> => new Promise((resolve) => child.on('close', resolve).on('error', () => resolve(null)));
  const timer = setTimeout(() => ssh.kill(), FETCH_MS);
  const untarred = ended(tar).then((code) => {
    // Nobody reads what ssh still sends: it would wait for ever to write it. A tar that failed needs no more of it.
    ssh.stdout.resume();
    if (code !== 0) ssh.kill();
    return code;
  });
  const [sshCode, tarCode] = await Promise.all([ended(ssh), untarred]);
  clearTimeout(timer);
  if (sshCode !== 0 || tarCode !== 0) throw new Error(`the task was not fetched (ssh ${sshCode ?? 'cut off'}, tar ${tarCode ?? 'cut off'}): ${said.trim().split('\n').pop() || 'nothing said'}`);
}

/** The machine of machines.yaml as an `OfferLink`: its own `claudestrator` reads and settles the offer. */
export function sshOfferLink({ machine, ssh }: { machine: MachineConfig; ssh: Ssh }): OfferLink {
  const cli = remotePath(machine.cli);
  const ws = remotePath(machine.workspace);
  const fail = (what: string, r: { code: number | null; stderr: string }): Error => new Error(`${machine.name} ${what} (ssh ${r.code ?? 'timed out'}): ${r.stderr.trim().split('\n').pop() || 'nothing said'}`);
  return {
    async offer(taskId) {
      const r = await ssh.run(machine.ssh, `${cli} handoff offer ${shq(taskId)} --json --workspace ${ws}`, OFFER_MS);
      const answer = r.code === 0 ? parseOfferAnswer(r.stdout) : null;
      if (!answer) throw fail('did not say what it offers', r);
      return answer.offer;
    },
    fetch: ({ taskId, into }) => sshUntar({ host: machine.ssh, command: `${cli} handoff offer ${shq(taskId)} --tar --workspace ${ws}`, into }),
    async taken({ taskId, handoffId, received }) {
      const r = await ssh.run(machine.ssh, `${cli} handoff taken ${shq(taskId)} ${shq(handoffId)}${received ? '' : ' --refused'} --json --workspace ${ws}`, OFFER_MS);
      if (r.code !== 0) throw fail(`was not told the task ${received ? 'came in' : 'was refused'}`, r);
    },
  };
}
