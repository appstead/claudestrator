// The wire between the IDE plugin (Kotlin) and this process: one JSON object per line on stdin/stdout.
// stdout carries only this protocol; anything the engine prints goes to stderr (see transport.ts).
// The Kotlin side of it is `Protocol.kt`; change both together.
import type { Notice } from '../../../core/src/notices';

/** Plugin → sidecar. */
export type Incoming =
  /** `storageDir` is the project's own folder; `globalStorageDir` the one all projects share (their global state). */
  /** `firstTerminal`: the id this engine's first terminal gets, past those of the engines before it in this IDE. */
  | { type: 'init'; workspaceFolders: string[]; settings: Settings; storageDir: string; globalStorageDir: string; extensionDir: string; version: string; firstTerminal: number }
  | { type: 'settings'; settings: Settings; changed: string[] }
  | { type: 'page'; msg: unknown }
  | { type: 'dashboard'; route?: unknown; reveal?: boolean }
  | { type: 'dashboardClosed' }
  /** Whether the dashboard's tab is in view, or behind another one. */
  | { type: 'dashboardShown'; shown: boolean }
  /** Whether the task list shows in the IDE: hidden, the minute's refresh reads only the limits. */
  | { type: 'taskList'; shown: boolean }
  | { type: 'call'; id: number; method: string; params?: Record<string, unknown> }
  | { type: 'res'; id: number; ok: boolean; data?: unknown; error?: string }
  | { type: 'terminalClosed'; id: number; code?: number }
  | { type: 'shutdown' };

/** Sidecar → plugin. */
export type Outgoing =
  | { type: 'ready' }
  | { type: 'fatal'; message: string }
  | { type: 'post'; msg: unknown }
  | { type: 'revealDashboard' }
  | { type: 'state'; root: string | null; cards: unknown[]; limits: unknown }
  /** An engine event, with what to show for it outside the dashboard (null: nothing). */
  | { type: 'engine'; name: string; data: unknown; notice: Notice | null }
  | { type: 'req'; id: number; method: string; params: unknown }
  | { type: 'res'; id: number; ok: boolean; data?: unknown; error?: string };

/** Flat, like VS Code's: `claudestrator.claudePath`, `claudestrator.atlassian.site`, … */
export type Settings = Record<string, unknown>;
