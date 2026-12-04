/** What stops the agents and the phone: the orchestrator, with the engine of its folder and those it retired. */
export interface Stoppable {
  shutdown(reason: string): Promise<void>;
}

/**
 * Agents are children of this process; stopped cleanly, their tasks resume from the same step. Every engine's: one
 * retired by a change of folder may still run agents of its own. The phone's tunnel program is one too: it ends.
 */
export async function stopAgents(orch: Stoppable | undefined): Promise<void> {
  await orch?.shutdown('the IDE closed the project');
}
