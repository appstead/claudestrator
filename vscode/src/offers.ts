// The tasks your other machines offer back to this one (handoff-offer.ts: "Return" on the phone, for a laptop no machine
// can reach): taken in here as soon as this window lists them, over its own ssh link; and "Bring here", which has the
// machine offer one first. An offer that failed to come in is not tried again by itself: Bring here tries it again.
import * as os from 'os';
import { importTask } from '../../core/src/handoff-import';
import { sshOfferLink, takeOffer, type TakeResult } from '../../core/src/handoff-take';
import type { Engine } from '../../core/src/engine';
import type { Machines } from '../../core/src/machines';

export interface OfferTakerArgs {
  machines: () => Machines | null;
  engine: () => Engine | null;
  /** Whether Claude Code is found here: a task is not taken where no agent could run it. */
  claude: () => boolean;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** This machine as the others name it: what it hands over as. */
  me?: string;
  /** Takes an offered task in: over ssh into the engine's workspace by default; tests pass a fake. */
  takeIn?: (args: TakeInArgs) => Promise<TakeResult>;
}

export interface TakeInArgs {
  machines: Machines;
  engine: Engine;
  machine: string;
  taskId: string;
  me: string;
  claude: boolean;
}

/** The offer read, its archive fetched and taken in, over this machine's ssh link to the other. */
function takeInOverSsh({ machines, engine, machine, taskId, me, claude }: TakeInArgs): Promise<TakeResult> {
  const link = sshOfferLink({ machine: machines.config(machine), ssh: machines.ssh });
  const receive = async (archive: string) => importTask({ archive, layout: engine.layout, workspace: engine.workspace, here: { config: await engine.config(), claude } });
  return takeOffer({ taskId, link, me, layout: engine.layout, receive });
}

export class OfferTaker {
  readonly #a: OfferTakerArgs;
  readonly #me: string;
  /** `machine/task` being taken now, and those tried by themselves once. */
  readonly #busy = new Set<string>();
  readonly #tried = new Set<string>();

  constructor(args: OfferTakerArgs) {
    this.#a = args;
    this.#me = args.me ?? os.hostname();
  }

  /** Takes in each task offered to this machine that was not tried yet; one offered again after is tried again. */
  scan(): void {
    const offered = new Set<string>();
    for (const m of this.#a.machines()?.list() ?? []) {
      for (const t of m.tasks) {
        const key = `${m.name}/${t.taskId}`;
        if (t.offeredTo !== this.#me) continue;
        offered.add(key);
        if (this.#tried.has(key) || this.#busy.has(key)) continue;
        this.#tried.add(key);
        void this.#take(m.name, t.taskId).then(
          (r) => this.#tell({ machine: m.name, taskId: t.taskId, r }),
          (e: unknown) => this.#a.log('error', `${t.taskId} was not brought here from ${m.name}: ${(e as Error).message}`)
        );
      }
    }
    for (const key of this.#tried) if (!offered.has(key)) this.#tried.delete(key);
  }

  /** Has `machine` offer the task to this one, then takes it in: "Bring here". Throws why it did not come. */
  async bringHere({ machine, taskId }: { machine: string; taskId: string }): Promise<{ goesOn: boolean }> {
    const machines = this.#a.machines();
    if (!machines) throw new Error('This app reaches no other machine');
    await machines.offer({ machine, taskId, to: this.#me });
    const r = await this.#take(machine, taskId);
    if (r.status === 'taken') return { goesOn: r.goesOn };
    throw new Error(r.status === 'refused' ? r.blocks.map((b) => b.message).join('\n') : r.reason);
  }

  async #take(machine: string, taskId: string): Promise<TakeResult> {
    const key = `${machine}/${taskId}`;
    if (this.#busy.has(key)) throw new Error(`${taskId} is being brought here already`);
    const machines = this.#a.machines();
    const engine = this.#a.engine();
    if (!machines || !engine) throw new Error('Claudestrator has no workspace open here');
    this.#busy.add(key);
    try {
      const r = await (this.#a.takeIn ?? takeInOverSsh)({ machines, engine, machine, taskId, me: this.#me, claude: this.#a.claude() });
      if (r.status === 'taken' && r.goesOn) await engine.resume(taskId);
      return r;
    } finally {
      this.#busy.delete(key);
    }
  }

  #tell({ machine, taskId, r }: { machine: string; taskId: string; r: TakeResult }): void {
    if (r.status === 'taken') this.#a.log('info', `${taskId} came back from ${machine}${r.goesOn ? ' and goes on here' : ', stopped'}`);
    else if (r.status === 'refused') this.#a.log('warn', `${taskId} was not taken from ${machine}: ${r.blocks.map((b) => b.message).join('; ')}`);
  }
}
