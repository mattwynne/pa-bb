import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

export async function withCodingFixture({ base, cli, root, app, env }, review) {
  const repo = join(root, 'synthetic-project');
  await mkdir(repo);
  const git = (...args) => promisify(execFile)('git', args, { cwd: repo, env });
  await git('init', '-b', 'main');
  await writeFile(join(repo, 'example.md'), '# Synthetic source\n');
  await git('add', 'example.md');
  await git('-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.com', 'commit', '-m', 'Seed project');
  await writeFile(join(repo, 'example.md'), '# Synthetic change\n');
  const daemon = spawn(process.execPath, [
    join(app, 'dist/bb-app.js'), 'host-daemon', 'join', '--server-url', base,
  ], { env, cwd: root, stdio: 'ignore' });
  try {
    await cli('plugin', 'install', 'builtin:provider-acp', '--yes', '--json');
    await cli('plugin', 'config', 'provider-acp', 'set', 'customAgents', JSON.stringify([{
      id: 'pa-mode-review', displayName: 'Synthetic review', command: process.execPath,
      args: [fileURLToPath(new URL('./synthetic-agent.mjs', import.meta.url))],
    }]));
    await cli('settings', 'general', 'defaultProviderId', 'acp-pa-mode-review');
    let machine;
    for (let i = 0; i < 60 && !machine; i++) {
      machine = JSON.parse(await cli('machine', 'list', '--json')).find(host => host.status === 'connected');
      if (!machine) await setTimeout(200);
    }
    assert.ok(machine, 'Synthetic BB host daemon connected');
    const project = JSON.parse(await cli('project', 'create', '--name', 'Synthetic project', '--root', repo, '--machine', machine.id, '--json'));
    const thread = JSON.parse(await cli('thread', 'spawn', '--project', project.id, '--environment', repo,
      '--provider', 'acp-pa-mode-review', '--title', 'Synthetic coding thread', '--prompt', 'Synthetic review', '--json'));
    await cli('thread', 'wait', thread.id, '--status', 'idle', '--timeout', '20s');
    const ready = JSON.parse(await cli('thread', 'show', thread.id, '--json'));
    await review({ project, thread: { ...thread, ...ready } });
  } finally {
    daemon.kill('SIGTERM');
  }
}
