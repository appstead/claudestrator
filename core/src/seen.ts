// Which finished tasks you have looked at: a task that finished since you last opened it is new, as a message you have
// not read. Kept by the host (VS Code's global state, a file in the other hosts), per workspace, never in the task
// folder: what one person has seen is not the task's.

/** Where it is kept: a value of the host's own storage (a memento key). */
interface SeenStore {
  get(): unknown;
  set(value: SeenData): PromiseLike<void>;
}

interface SeenData {
  /** When this was first kept: a task that finished before it counts as seen, so an update marks no old task new. */
  since: string;
  /** The task, and when it last changed (its `updatedAt`) as you saw it. */
  tasks: Record<string, string>;
}

/** Tasks kept per workspace: the newest by when you saw them. */
const KEEP = 500;

/** The stored value, or null when it is not that shape: then it starts again, from now. */
function parseSeen(v: unknown): SeenData | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const { since, tasks } = v as Record<string, unknown>;
  if (typeof since !== 'string' || typeof tasks !== 'object' || tasks === null || Array.isArray(tasks)) return null;
  const clean = Object.entries(tasks as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string');
  return { since, tasks: Object.fromEntries(clean) };
}

class SeenTasks {
  private data: SeenData;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: SeenStore,
    now: () => Date = () => new Date()
  ) {
    const kept = parseSeen(store.get());
    this.data = kept ?? { since: now().toISOString(), tasks: {} };
    if (!kept) void this.store.set(this.data);
  }

  /** Whether a finished task changed since you last saw it (`at`: its `updatedAt`). */
  isNew(taskId: string, at: string): boolean {
    return at > this.data.since && (this.data.tasks[taskId] ?? '') < at;
  }

  /** You looked at the task as it is at `at`: it is no longer new. */
  see(taskId: string, at: string): void {
    if ((this.data.tasks[taskId] ?? '') >= at) return;
    const tasks = { ...this.data.tasks, [taskId]: at };
    const ids = Object.keys(tasks);
    if (ids.length > KEEP) for (const id of ids.sort((a, b) => tasks[a]!.localeCompare(tasks[b]!)).slice(0, ids.length - KEEP)) delete tasks[id];
    this.data = { since: this.data.since, tasks };
    void this.store.set(this.data);
    for (const fn of this.listeners) fn();
  }

  /** Called after each `see` that changed something. */
  onChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => void this.listeners.delete(fn) };
  }
}

/** A store that keeps nothing past the process: an engine no host gave one (a test, a script). */
function memorySeen(): SeenStore {
  let value: unknown;
  return { get: () => value, set: async (v) => void (value = v) };
}

export type { SeenData, SeenStore };
export { SeenTasks, memorySeen, parseSeen };
