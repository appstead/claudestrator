// What the host and the page say about the settings (wire.ts): the editor's, and the phone's (Telegram, its tunnel).
// Types only, like wire.ts: the page reads them too.
import type { PageColors, PageTheme } from './colors';
import type { SoundLevel } from './sounds';
import type { Account, AccountEntry, HealthSummary } from './wire-config';

// ---------- settings ----------

export interface SettingsData {
  claudePath: string | undefined;
  claudeConfigDir: string | undefined;
  claudeConfigDirResolved: string;
  settingSources: string[] | undefined;
  askPermissions: boolean | undefined;
  notifications: string | undefined;
  /** `claudestrator.sound`: off, needsYou or all. */
  sound: SoundLevel;
  /** `claudestrator.colors`: the page's palette, or the editor's theme. */
  colors: PageColors;
  /** `claudestrator.themeColor`: #rrggbb, what `custom` is made of. */
  themeColor: string;
  /** `claudestrator.buttonColor`: #rrggbb, or empty for the palette's. */
  buttonColor: string;
  /** Dark or light (`claudestrator.theme`). */
  theme: PageTheme;
  workspaceFolder: string | undefined;
  /** Where `workspaceFolder` is set: your user settings, or this workspace's own (`.vscode/settings.json`). */
  workspaceFolderFrom: 'user' | 'workspace' | null;
  root: string | null;
  /**
   * Where the project's tasks are (`inOrch`: in its workspace's `.orch`, not moved yet); `legacy`: what that `.orch`
   * still holds, for Move: its tasks, also once the project is in the work directory, worktrees and config versions.
   */
  state: { root: string; inOrch: boolean; legacy: { tasks: number; worktrees: number; snapshots: number } | null } | null;
  accounts: AccountEntry[];
  account: Account;
  atlassian: { site: string; email: string; hasToken: boolean; fromEnv: boolean; connected: boolean; mcp: { server: string; site: string | undefined } | null };
  bitbucket: { email: string; hasToken: boolean; fromEnv: boolean; connected: boolean };
  telegram: TelegramSettings;
  health: HealthSummary;
}

/**
 * Where this process's Telegram bot is: asking Telegram who it is, polling, another Claudestrator process polling it,
 * something else polling it (`conflict`), a token Telegram does not know, or stopped.
 */
export type RemoteState = 'starting' | 'polling' | 'elsewhere' | 'conflict' | 'rejected' | 'stopped';

/** The program that opens the way from the phone to the computer (`claudestrator.telegramTunnel`). */
export type TunnelChoice = 'cloudflared' | 'ngrok' | 'ssh';

/** Your own server, for the `ssh` tunnel: where ssh goes, the https address it serves, the port it forwards from. */
export interface ServerTunnel {
  host: string;
  url: string;
  port: number;
}

/** The Telegram bot, as the settings show it. */
export interface TelegramSettings {
  hasToken: boolean;
  /** The bot's @username, once Telegram said it. */
  bot: string | null;
  /** The person it answers. */
  paired: string | null;
  /** A code made to pair, not yet sent. */
  code: TelegramCode | null;
  /** This process's bot; null without a token. */
  state: RemoteState | null;
  /** The dashboard's address for the phone, while this process serves it (its tunnel is up). */
  app: string | null;
  tunnel: TunnelChoice;
  server: ServerTunnel;
  /** What the bot writes about by itself. */
  news: PhoneNews[];
}

/** What the bot can write about: a task's question, a task's end, a tool an agent asks to use, a limit almost used up. */
export type PhoneNews = 'needsYou' | 'finished' | 'permission' | 'limit';

export interface TelegramCode {
  code: string;
  expiresAt: number;
  /** The link that sends the code, as a QR code for the phone's camera; null until the bot's name is known. */
  qr: { side: number; path: string } | null;
}

export interface AtlassianUser {
  name: string | undefined;
  email: string | undefined;
}
