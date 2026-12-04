/** What stops the agents: the orchestrator, with the engine of its folder and those it retired when the folder changed. */
export interface Stoppable {
  stopAll(reason?: string): Promise<void>;
}

/**
 * Agents are children of this process; stopped cleanly, their tasks resume from the same step. Every engine's: one
 * retired by a change of folder may still run agents of its own.
 */
export async function stopAgents(orch: Stoppable | undefined): Promise<void> {
  await orch?.stopAll('the IDE closed the project');
}
