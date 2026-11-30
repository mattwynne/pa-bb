import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';

const exec = promisify(execFile);
const slug = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/;
export const githubRepository = z.string().trim().transform(value =>
  value.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/i, ''),
).pipe(z.string().regex(slug, 'Enter a GitHub repository as owner/repository.'));

const repositoryResult = z.object({
  id: z.number().safe().positive(), full_name: z.string().regex(slug),
  private: z.boolean(), archived: z.boolean(), permissions: z.object({ push: z.boolean() }).optional(),
});
const accountResult = z.object({ login: z.string().min(1).max(100) });

export type GitHubAccess = { repository: string; repositoryId: number };

export class GitHubAccessError extends Error {
  constructor(readonly code: 'github_login' | 'github_repository' | 'github_private' | 'github_write_access' | 'github_changed') {
    super(code);
  }
}

async function api(endpoint: string): Promise<unknown> {
  const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', endpoint], {
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '' }, timeout: 15_000, maxBuffer: 128 * 1024,
  });
  return JSON.parse(stdout);
}

export class GitHub {
  constructor(private readonly read = api) {}

  private async repository(repository: string) {
    let result;
    try { result = repositoryResult.parse(await this.read('repos/' + githubRepository.parse(repository))); }
    catch { throw new GitHubAccessError('github_repository'); }
    if (result.full_name.toLowerCase() !== repository.toLowerCase()) throw new GitHubAccessError('github_changed');
    if (!result.private) throw new GitHubAccessError('github_private');
    if (result.archived || result.permissions?.push !== true) throw new GitHubAccessError('github_write_access');
    return result;
  }

  async connect(repository: string): Promise<GitHubAccess & { login: string }> {
    let login;
    try { ({ login } = accountResult.parse(await this.read('user'))); }
    catch { throw new GitHubAccessError('github_login'); }
    const result = await this.repository(githubRepository.parse(repository));
    return { repository: result.full_name, repositoryId: result.id, login };
  }

  async verify(access: GitHubAccess, remote: string): Promise<void> {
    if (remote !== this.remote(access)) throw new GitHubAccessError('github_changed');
    const result = await this.repository(access.repository);
    if (result.id !== access.repositoryId) throw new GitHubAccessError('github_changed');
  }

  remote(access: GitHubAccess): string {
    return 'https://github.com/' + access.repository + '.git';
  }
}
