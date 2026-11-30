import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHub, GitHubAccessError, githubRepository } from '../adapters/github.js';

test('GitHub backup verifies the existing account and canonical private repository', async () => {
  const requests: string[] = [];
  const github = new GitHub(async endpoint => {
    requests.push(endpoint);
    return endpoint === 'user' ? { login: 'account' } :
      { id: 42, full_name: 'Owner/Backup', private: true, archived: false, permissions: { push: true } };
  });
  const access = await github.connect('https://github.com/owner/backup.git');
  assert.deepEqual(access, { login: 'account', repository: 'Owner/Backup', repositoryId: 42 });
  const remote = github.remote(access);
  assert.equal(remote, 'https://github.com/Owner/Backup.git');
  await github.verify(access, remote);
  assert.deepEqual(requests, ['user', 'repos/owner/backup', 'repos/Owner/Backup']);
  await assert.rejects(github.verify(access, 'https://github.com/Other/Backup.git'), { code: 'github_changed' });
  assert.equal(githubRepository.safeParse('https://other.example/Owner/Backup.git').success, false);
  assert.equal(githubRepository.safeParse('https://user:secret@github.com/Owner/Backup.git').success, false);
});

test('delivery refuses a changed identity, public repository, or lost write access', async () => {
  const original = { id: 42, full_name: 'Owner/Backup', private: true, archived: false, permissions: { push: true } };
  let reply = original;
  const github = new GitHub(async () => reply);
  const access = { repository: 'Owner/Backup', repositoryId: 42 };
  const remote = github.remote(access);

  for (const [next, code] of [
    [{ ...original, id: 43 }, 'github_changed'],
    [{ ...original, private: false }, 'github_private'],
    [{ ...original, permissions: { push: false } }, 'github_write_access'],
    [{ ...original, archived: true }, 'github_write_access'],
  ] as const) {
    reply = next;
    await assert.rejects(github.verify(access, remote), { code });
  }
  const missing = new GitHub(async () => { throw new Error('private provider error'); });
  await assert.rejects(missing.verify(access, remote), error =>
    error instanceof GitHubAccessError && error.message === 'github_repository');
});
