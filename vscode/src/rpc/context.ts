// What the dashboard's request handlers get of their page session: the orchestrator, the workspace and its engine,
// the page, and the questions put to you before something is done.
import * as vscode from 'vscode';
import type { Engine } from '../../../core/src/engine';
import type { HealthSummary, HostMessage, PipelineEdit, SyncRun } from '../../../core/src/wire';
import type { TaskState } from '../../../core/src/types';
import type { Orchestrator } from '../orchestrator';

/** Where the order of the start screen's account tiles, and their short names, are kept (globalState). */
const ACCOUNT_ORDER = 'claudestrator.accountOrder';
/** The workspace whose start screen is passed by: you ticked Remember there. */
const ACCOUNT_KEPT = 'claudestrator.accountKept';
const ACCOUNT_ALIASES = 'claudestrator.accountAliases';
/** The MCP servers hidden on the Integrations page, by name (globalState): this machine's, as its servers are. */
const MCP_HIDDEN = 'claudestrator.mcpHidden';

/** The languages the agents may be asked to write in. */
const LANGUAGES = ['English', 'Ukrainian', 'German', 'French', 'Spanish', 'Polish', 'Portuguese', 'Italian', 'Japanese', 'Chinese'];

/** Where a page session's page is: whether it is in view, and how a message gets to it. */
interface PageView {
  readonly visible: boolean;
  post(msg: HostMessage): Thenable<boolean>;
}

/** A yes-or-no question before something is done: its text, more about it, and the button that says yes. */
interface Question {
  message: string;
  detail: string;
  action: string;
}

/** A question as a modal of the editor: whether its action was chosen. */
async function askModal({ message, detail, action }: Question): Promise<boolean> {
  return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
}

/** The page session, as its request handlers use it. */
interface RpcContext {
  readonly orch: Orchestrator;
  readonly context: vscode.ExtensionContext;
  /** The workspace's engine; throws without a folder. */
  readonly engine: Engine;
  /** The workspace folder. */
  readonly root: string;
  readonly view: PageView;
  /** The last sync of repos, for the deletion that follows it. */
  syncRun: SyncRun | null;
  post(msg: HostMessage): Thenable<boolean>;
  /** A question for the computer: whether its action was chosen (the phone's session refuses to ask). */
  confirm(q: Question): Promise<boolean>;
  /** Your yes, in the editor's own dialog, to what changes what the machine runs; throws without it. */
  confirmRun(args: { message: string; detail: string }): Promise<void>;
  healthSummary(): Promise<HealthSummary>;
  accountAliases(): Record<string, string>;
  mcpHidden(): string[];
  pipelineEdit(state: TaskState): Promise<PipelineEdit | null>;
}

export { LANGUAGES, ACCOUNT_KEPT, ACCOUNT_ORDER, ACCOUNT_ALIASES, MCP_HIDDEN, askModal };
export type { RpcContext, PageView, Question };
