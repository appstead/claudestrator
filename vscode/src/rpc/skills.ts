// The Claude Code skills the dashboard lists, adds and removes: the account's and the project's.
import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { exists } from '../../../core/src/files';
import * as skills from '../../../core/src/skills';
import type { RpcHandlers, SkillScope } from '../../../core/src/wire';
import { type RpcContext } from './context';

function skillsRpc(ctx: RpcContext) {

  // ---------- skills ----------

  /** The skills folders a skill can go to: the account's the agents use (as you see it in the rail), and the project's. */
  const skillDirs = (): { userDir: string; projectDir: string | null } => {
    const accountDir = ctx.orch.accounts.choice().dir ?? path.join(os.homedir(), '.claude');
    return { userDir: skills.skillsDirOf('user', { accountDir, workspace: null }), projectDir: ctx.root ? skills.skillsDirOf('project', { accountDir, workspace: ctx.root }) : null };
  };

  const skillsDir = (scope: SkillScope): string => {
    const { userDir, projectDir } = skillDirs();
    if (scope === 'user') return userDir;
    if (!projectDir) throw new Error('Open a folder to add a skill to its project');
    return projectDir;
  };

  return {

    async $skills() {
      return skills.listSkills(skillDirs());
    },

    async $addSkill({ name, scope }: { name: string; scope: SkillScope }) {
      await skills.addSkill({ name, skillsDir: skillsDir(scope) });
    },

    async $removeSkill({ name, scope }: { name: string; scope: SkillScope }) {
      const dir = path.join(skillsDir(scope), name);
      const ok = await vscode.window.showWarningMessage(`Remove the skill ${name}?`, { modal: true, detail: `Its folder ${dir.replace(os.homedir(), '~')} is deleted, with any change you made to it. Add it again any time from Settings.` }, 'Remove');
      if (ok !== 'Remove') return { removed: false };
      await skills.removeSkill({ name, skillsDir: skillsDir(scope) });
      return { removed: true };
    },

    async $openSkill({ name, scope }: { name: string; scope: SkillScope }) {
      const file = path.join(skillsDir(scope), name, 'SKILL.md');
      if (!(await exists(file))) throw new Error(`${name} is not added there`);
      await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.Beside });
    },
  } satisfies Partial<RpcHandlers>;
}

export { skillsRpc };
