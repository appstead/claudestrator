// A pull request under review, for the tests of its review: a workspace whose repo's origin looks like GitHub but is a
// bare repo here with the PR's ref in it, and gh answered by a fake.
import * as fs from 'fs';
import * as path from 'path';

import { git, workspace } from './e2e';
import type { ExecResult } from '../../src/git';
import type { Run } from '../../src/forge';

const ok = (stdout: unknown): ExecResult => ({ code: 0, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: '' });

/**
 * `api` with an origin at git@github.com:acme/api.git that is a bare repo here, and pull request #12 in it: a branch
 * adding src/cap.js, under GitHub's own ref for it. The checkout stays on main.
 */
function prWorkspace(config = 'repos:\n  api: {}\n') {
  const ws = workspace(['api'], config);
  const api = path.join(ws, 'api');
  const bare = path.join(ws, 'api-remote.git');
  git(ws, 'init', '-q', '--bare', bare);
  git(api, 'remote', 'add', 'origin', 'git@github.com:acme/api.git');
  git(api, 'config', `url.${bare}.insteadOf`, 'git@github.com:acme/api.git');
  git(api, 'push', '-q', 'origin', 'main');
  git(api, 'switch', '-q', '-c', 'feat/cap');
  fs.mkdirSync(path.join(api, 'src'));
  fs.writeFileSync(path.join(api, 'src', 'cap.js'), 'const CAP = 100;\nfunction bet(x) { return x; }\nmodule.exports = { bet, CAP };\n');
  git(api, 'add', '.');
  git(api, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'cap bets');
  const sha = git(api, 'rev-parse', 'HEAD');
  git(api, 'push', '-q', 'origin', 'HEAD:refs/pull/12/head');
  git(api, 'switch', '-q', 'main');
  git(api, 'branch', '-q', '-D', 'feat/cap');
  return { ws, api, sha };
}

/**
 * gh as GitHub would answer it about #12, recording the reviews posted and the line comments sent on their own.
 * `refuseLine`: a review with line comments is refused (422), and so is a line comment on that line. `fork`: its branch
 * is in another repository. You are `me` on GitHub; `author` opened it, `commitsBy` made its commits.
 */
function fakeGh(sha: string, posted: Record<string, unknown>[], { refuseLine, single = [], fork = false, author = 'me', commitsBy = ['me'] }: { refuseLine?: number; single?: Record<string, unknown>[]; fork?: boolean; author?: string; commitsBy?: string[] } = {}): Run {
  return async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line === 'gh api --hostname github.com user') return ok({ login: 'me' });
    if (/^gh pr view 12 --repo acme\/api --json /.test(line)) return ok({ title: 'Cap bets at 100', body: 'Bets above the cap must be refused.\n\n## Acceptance criteria\n- a bet over 100 is refused', url: 'https://github.com/acme/api/pull/12', baseRefName: 'main', headRefName: 'feat/cap', headRefOid: sha, isCrossRepository: fork, author: { login: author }, commits: commitsBy.map((login) => ({ authors: [{ login }] })), comments: [{ author: { login: 'ann' }, createdAt: '2026-11-08T00:00:00Z', body: 'please check the cap' }] });
    if (/^gh api --hostname github\.com --method POST .* repos\/acme\/api\/pulls\/12\/reviews$/.test(line)) {
      const body = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1]!, 'utf8')) as Record<string, unknown>;
      posted.push(body);
      if (refuseLine !== undefined && (body.comments as unknown[]).length) return { code: 1, stdout: '', stderr: 'gh: Unprocessable Entity (HTTP 422): Line could not be resolved' };
      return ok({ html_url: 'https://github.com/acme/api/pull/12#pullrequestreview-1' });
    }
    if (/^gh api --hostname github\.com --method POST .* repos\/acme\/api\/pulls\/12\/comments$/.test(line)) {
      const body = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1]!, 'utf8')) as Record<string, unknown>;
      single.push(body);
      return body.line === refuseLine ? { code: 1, stdout: '', stderr: 'gh: Unprocessable Entity (HTTP 422): line must be part of the diff' } : ok({ id: 9 });
    }
    return { code: 1, stdout: '', stderr: `no rule for ${line}` };
  };
}

export { ok, prWorkspace, fakeGh };
