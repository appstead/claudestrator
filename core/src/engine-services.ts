// A repo's checks run outside any task, and the services they need: started once the user let them run as they are,
// waited for until ready, shared by the tasks that need them.
import * as fs from 'fs';
import * as path from 'path';
import { rememberRuns, runGates } from './gates';
import { GitRepo } from './git';
import { Services, ServiceApprovals, approvalHash, approvalNeeded, type ServiceStatus } from './services';
import { EngineError } from './errors';
import type { Launcher } from './sandbox';
import type { Emits } from './engine-shared';
import type { PendingService } from './wire';
import type { Config, RepoConfig } from './types';
import type { StateLayout } from './state';

/** How much of what the agents changed in a service's files its approval shows. */
const SERVICE_DIFF_CHARS = 8000;

export interface PrepareServicesArgs {
  taskId: string;
  repo: RepoConfig;
  dir: string;
  signal?: AbortSignal | undefined;
}

/** The variables the services give a repo's checks, or why they cannot run. */
export type ServiceEnv = { env: Record<string, string> } | { problem: string };

/** What the checks and their services read of the engine. */
export interface ChecksContext extends Emits {
  readonly workspace: string;
  readonly layout: StateLayout;
  /** The repos' services that run now, shared by the tasks that need them. */
  readonly services: Services;
  /** Which services you let run outside the sandbox, as they are. */
  readonly serviceApprovals: ServiceApprovals;
  /** The services a task's checks wait for your approval of, by task. */
  readonly serviceWaits: Map<string, PendingService[]>;
  config(): Promise<Config>;
  ensureSandbox(config: Config): Promise<void>;
  sandboxFor(config: Config, allowWrite: string[], opts?: { git?: boolean; runsOutside?: string[] }): Launcher | undefined;
  runsOutside(dirs: string[]): Promise<string[]>;
}

export class RepoChecks {
  constructor(private readonly ctx: ChecksContext) {}

  /** Runs one repo's gates on its current changes, outside any task. */
  async runGatesNow(repoName: string, force?: boolean) {
    const config = await this.ctx.config();
    const repo = config.repos[repoName];
    if (!repo) throw new EngineError('unknown_repo', `no repo "${repoName}" in the config`);
    const dir = path.resolve(this.ctx.workspace, repo.path);
    await this.ctx.ensureSandbox(config);
    // Its services run for this one run of its checks, as for a task of their own.
    const user = `checks:${repoName}`;
    try {
      const services = await this.prepareServices({ taskId: user, repo, dir });
      if ('problem' in services) return { repo: repoName, status: 'fail' as const, results: [{ repo: repoName, gate: '(services)', status: 'fail' as const, unfixable: services.problem }], summary: `FAIL ${repoName} services: ${services.problem}` };
      const run = await runGates({ repo, dir, logDir: this.ctx.layout.gates, force, launch: this.ctx.sandboxFor(config, [dir], { runsOutside: await this.ctx.runsOutside([dir]) }), keepEnv: config.policy.checkEnv, env: services.env });
      await rememberRuns(this.ctx.layout.gates, run);
      return run;
    } finally {
      await this.ctx.services.release(user);
    }
  }

  /**
   * Starts the repo's services for the task, each once you let it run as it is, and waits until they are ready. Their
   * variables for the checks, or why they cannot run: waiting for your approval (kept for the task screen in
   * `serviceWaits`), or one that did not start. `repo.baseBranch` is where the task started: a file of a service that
   * changed since is one the agents changed.
   */
  async prepareServices({ taskId, repo, dir, signal }: PrepareServicesArgs): Promise<ServiceEnv> {
    this.ctx.serviceWaits.delete(taskId);
    if (!repo.services.length) return { env: {} };
    const changed = repo.services.some((s) => s.inputs.length) ? new Set(await new GitRepo(dir).changedFiles(repo.baseBranch).catch(() => [] as string[])) : new Set<string>();
    const waits: PendingService[] = [];
    for (const service of repo.services) {
      const inputs: Record<string, string | null> = {};
      for (const f of service.inputs) inputs[f] = await fs.promises.readFile(path.join(dir, f), 'utf8').catch(() => null);
      const hash = approvalHash({ repo: repo.name, s: service, inputs });
      const changedInputs = service.inputs.filter((f) => changed.has(f.replace(/\\/g, '/').replace(/^(\.\/)+/, '')));
      const reason = approvalNeeded({ service, changedInputs, approved: await this.ctx.serviceApprovals.has(hash) });
      if (!reason) continue;
      const git = new GitRepo(dir);
      const diff = changedInputs.length ? (await git.git('diff', '--no-color', await git.baseRef(repo.baseBranch), '--', ...changedInputs).catch(() => null))?.stdout ?? '' : '';
      waits.push({ repo: repo.name, name: service.name, run: service.run, ...(service.stop && { stop: service.stop }), inputs: changedInputs, ...(diff && { diff: diff.length > SERVICE_DIFF_CHARS ? `${diff.slice(0, SERVICE_DIFF_CHARS)}\n[… cut]` : diff }), reason, hash });
    }
    if (waits.length) {
      this.ctx.serviceWaits.set(taskId, waits);
      return { problem: waits.map((w) => `service ${w.name} runs outside the sandbox and waits for your approval: ${w.reason}. Approve it, then retry the checks.`).join('\n') };
    }
    const env: Record<string, string> = {};
    for (const service of repo.services) {
      const why = await this.ctx.services.acquire({ taskId, repo: repo.name, dir, service, signal });
      if (why) return { problem: `service ${service.name} did not start: ${why}` };
      Object.assign(env, service.env);
    }
    return { env };
  }

  /** You let the services a task's checks wait for run as they are: the next run of its checks starts them. */
  async approveServices(taskId: string): Promise<void> {
    for (const w of this.ctx.serviceWaits.get(taskId) ?? []) await this.ctx.serviceApprovals.add(w.hash);
    this.ctx.serviceWaits.delete(taskId);
    this.ctx.emit('changed', taskId);
  }

  /** The services that run now, for the Repos page. */
  serviceStatus(): ServiceStatus[] {
    return this.ctx.services.status();
  }
}
