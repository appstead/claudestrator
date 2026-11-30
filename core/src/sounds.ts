// A sound when a task needs you or finishes, played by the dashboard page while it is open (in every host the same
// page): which engine event sounds, at which level of the `claudestrator.sound` setting. Off unless you turn it on.
import type { EngineEvent } from './wire';

/** `off`: never. `needsYou`: a question for you (a checkpoint, a permission) or a failure. `all`: a finished task too. */
type SoundLevel = 'off' | 'needsYou' | 'all';
const SOUND_LEVELS: readonly SoundLevel[] = ['off', 'needsYou', 'all'];

/** The two sounds: something waits for you, or a task finished. */
type SoundKind = 'needsYou' | 'done';

/** The setting as stored, as one of its levels; anything else is off. */
const soundLevel = (v: unknown): SoundLevel => (v === 'needsYou' || v === 'all' ? v : 'off');

/** The sound an engine event makes at this level, or null. */
function soundFor(e: EngineEvent, level: SoundLevel): SoundKind | null {
  if (level === 'off') return null;
  switch (e.name) {
    case 'checkpoint':
    case 'permission':
      return 'needsYou';
    case 'log':
      return e.data.level === 'error' && e.data.taskId ? 'needsYou' : null;
    case 'finished':
      return level === 'all' ? 'done' : null;
    case 'changed':
    case 'output':
    case 'live':
    case 'permissionDone':
    case 'limits':
    case 'mcpLogin':
      return null;
    default: {
      const unhandled: never = e;
      return unhandled;
    }
  }
}

export type { SoundKind, SoundLevel };
export { SOUND_LEVELS, soundFor, soundLevel };
