// What an agent changed of a repo's own settings (`.claude/`, `.mcp.json`, hooks): kept as task artifacts for the user to
// apply, and written into the repo, outside the sandbox, only where it says and only once the user said yes.
import * as fs from 'fs';
import * as path from 'path';
import { inGitMetadata, inside } from './guard';
import { isInstructionsOnly, isProtectedFile } from './protected';
import { realPath } from './tool-policy';
import { taskRepos } from './git';
import { EngineError } from './errors';
import type { TaskService } from './store';
import type { Config, ProtectedChange, ProtectedMode, TaskState } from './types';
import type { StateLayout } from './state';

/** A change an agent wrote to a file of a repo's settings, held until its step ends. */
export interface Proposal {
  repo: string;
  dir: string;
  /** Its path in the repo, with forward slashes. */
  file: string;
  content: string;
}

export interface KeepProposalsArgs {
  taskId: string;
  agent: string;
  round: number;
  mode: ProtectedMode;
  proposals: Proposal[];
}

/** What keeping and applying those changes reads of the engine. */
export interface ProtectedContext {
  readonly workspace: string;
  readonly layout: StateLayout;
  readonly svc: TaskService;
  config(): Promise<Config>;
}

interface WriteProtectedArgs {
  dir: string;
  file: string;
  content: string;
}

export class ProtectedChanges {
  constructor(private readonly ctx: ProtectedContext) {}

  /**
   * Keeps what a step wrote of the repos' settings as task artifacts, for you to apply; with `policy.protectedChanges:
   * rules`, a rule of `.claude/rules/` (only instructions, as CLAUDE.md is) goes into the repo at once.
   */
  async keepProposals({ taskId, agent, round, mode, proposals }: { taskId: string; agent: string; round: number; mode: ProtectedMode; proposals: Proposal[] }): Promise<ProtectedChange[]> {
    const kept: ProtectedChange[] = [];
    for (const p of proposals) {
      if (mode === 'rules' && isInstructionsOnly(p.file)) {
        await this.writeProtected({ dir: p.dir, file: p.file, content: p.content });
        await this.ctx.svc.record(taskId, { type: 'note', message: `Applied ${p.repo}/${p.file}, a rule the ${agent} agent wrote (policy.protectedChanges: rules)` });
        continue;
      }
      const artifact = `proposed/r${round}/${p.repo}/${p.file}`;
      await this.ctx.svc.writeArtifact(taskId, artifact, p.content);
      kept.push({ repo: p.repo, file: p.file, artifact });
    }
    return kept;
  }

  /** Writes the changes to the repos' settings a task's checkpoint shows, as you answered "apply". */
  async applyProposed(s: TaskState): Promise<void> {
    const config = await this.ctx.config();
    if (config.policy.protectedChanges === 'off') throw new EngineError('protected_off', "Claudestrator does not apply changes to the repos' settings (Settings → Safety): make them yourself, then continue");
    // One tried with a command has no content to write: it stays yours to make.
    const written = (s.proposed ?? []).filter((c): c is ProtectedChange & { artifact: string } => Boolean(c.artifact));
    for (const c of written) {
      const repo = taskRepos({ workspace: this.ctx.workspace, layout: this.ctx.layout, state: s, config, names: [c.repo] })[0];
      if (!repo) throw new EngineError('protected_repo', `${c.repo} is not a repo of this task`);
      const content = await fs.promises.readFile(this.ctx.svc.artifactFile(s.taskId, c.artifact), 'utf8').catch(() => null);
      if (content === null) throw new EngineError('protected_missing', `the change to ${c.repo}/${c.file} is no longer in the task folder (${c.artifact})`);
      await this.writeProtected({ dir: repo.dir, file: c.file, content });
    }
    const files = written.map((c) => `${c.repo}/${c.file}`);
    if (files.length) await this.ctx.svc.record(s.taskId, { type: 'note', message: `Applied ${files.join(', ')}, as you confirmed` });
  }

  /**
   * Writes a file of a repo's settings, outside the sandbox: only where it says, in the repo, never through a link or a
   * hard link to somewhere else (git metadata, another project).
   */
  async writeProtected({ dir, file, content }: WriteProtectedArgs): Promise<void> {
    if (!isProtectedFile(file) || file.split('/').some((p) => p === '..' || p === '')) throw new EngineError('protected_path', `${file} is not a file of the repo's settings`);
    const abs = path.join(dir, ...file.split('/'));
    const real = await realPath(abs);
    if (!inside(real, await realPath(dir)) || inGitMetadata(real)) throw new EngineError('protected_path', `${file} leads out of the repo (to ${real})`);
    const st = await fs.promises.lstat(abs).catch(() => null);
    if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink > 1)) throw new EngineError('protected_path', `${file} is ${st.isSymbolicLink() ? 'a link' : st.isFile() ? 'a file with other names (hard links)' : 'not a file'}; change it yourself`);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, content);
  }
}
