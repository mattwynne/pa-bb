import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin as gtdPlugin } from '../../gtd/server.ts';
import { plugin as icloudPlugin } from '../server.ts';
import { plugin as obsidianPlugin } from '../../obsidian/server.ts';
import { emptyState } from '../core/ports.ts';
import { RcloneProcess } from '../adapters/rclone-process.ts';
import { syncArguments } from '../adapters/rclone-cloud-provider.ts';

export async function reviewSyncFixture(t, project, emailUrl, { mode, rejectBeforeWrite = false, areaId, cohort = false }) {
  assert.ok(mode === 'direct' || mode === 'legacy');
  const scanningFilesystem = mode === 'direct' ? 'ready' : 'guarded';
  const native = cohort && process.env.PA_GTD_TEST_NATIVE === '1';
  const directory = await mkdtemp('/tmp/pa-review-sync-');
  const remote = join(directory, 'replica/Vault');
  const projectStable = 'project-' + randomUUID(), areaStable = 'area-' + randomUUID(), generation = randomUUID();
  const personId = randomUUID(), personPath = 'Life/People/Cat.md';
  const note = cohort
    ? `---\nid: ${projectStable}\narea: ${areaStable}\n---\n\n## TODO\n\n- [ ] Buy paint [[Contexts/Errands]]\n\n## Notes\n\nKeep this paragraph.\n`
    : '# Synthetic project\n';
  const contextPath = 'Life/Contexts/Errands.md', markerPath = 'Life/GTD disposable cohort.md';
  const generated = cohort ? {
    [project.id]: note, [areaId]: `---\nid: ${areaStable}\n---\n\n## TODO\n\n- [ ] Sweep the studio\n`,
    [contextPath]: '# Errands\n', [markerPath]: `---\ngtd-cohort-generation: ${generation}\n---\n`,
    [personPath]: `---\nid: ${personId}\nname: Cat Example\n---\n`,
  } : undefined;
  const hash = text => createHash('sha256').update(text).digest('hex');
  const hosts = new Map();
  const saves = [];
  const commits = [];
  const changes = [];
  const hooks = {};
  let scan, releaseScan;
  const rpc = (caller, destination, method, input, signal) => hosts.get(destination).harness.behavior.callRpc(method, input, {
    experimental_caller: { kind: 'plugin', pluginId: caller },
    signal,
  });
  const host = (id, settings) => {
    const instance = createFakePluginHost({ pluginId: id, settings, sdk: { plugins: {
      list: async () => ({ plugins: [...hosts.keys()].map(id => ({ id, enabled: true, status: 'running' })) }),
      async callRpc(request) {
        const { pluginId, method, input, signal, outputSchema } = request;
        if (pluginId === 'fastmail') {
          assert.equal(method, 'fastmailConversationStatus');
          assert.deepEqual(input, { url: emailUrl });
          return outputSchema.parse({ status: 'ok', unread: 0, sender: null, latestAt: null });
        }
        if (id === 'obsidian' && pluginId === 'icloud' && mode === 'legacy') {
          // Keep the old file RPC path before the scan so a preparatory read
          // cannot promote the mirror to direct access. During the scan use
          // iCloud's actual guarded status, not a fabricated busy response.
          assert.ok(method !== 'mirrorDirectory' && method !== 'mirrorDirectoryGrant', 'legacy fixture requested a direct handoff');
          if (method === 'status') {
            const catalog = await status();
            return outputSchema.parse(catalog.mirrors[0].filesystem === 'ready'
              ? { ...catalog, mirrorAccessVersion: undefined } : catalog);
          }
        }
        if (method === 'addSectionLink') {
          saves.push(input);
          await hooks.beforeLinkSave?.(input);
          if (rejectBeforeWrite) await writeFile(join(local, project.id), note + 'Concurrent edit.\n');
        }
        if (method === 'fileCommit') commits.push(input);
        if (method === 'applyNoteChange') {
          changes.push(input);
          await hooks.beforeNoteChange?.(input);
        }
        if (id === 'gtd' && method === 'writeNoteSection') await hooks.beforeSectionWrite?.(input);
        if (id === 'gtd' && method === 'replayLocalMutation') await hooks.beforeLocalReplay?.(input);
        // Provide ready-state inventory metadata without Desktop. Guarded
        // inventory and all note mutations/receipts use the actual adapters.
        if (!native && method === 'vaultInventory' && areaId && (await status()).mirrors[0].filesystem === 'ready') {
          return outputSchema.parse({ source: { vaultId: project.source, name: 'Synthetic', cloudConnected: true,
            enabled: true, phase: 'ready', lastSuccess: null, failure: null },
          notes: [areaId, project.id, ...(cohort ? [contextPath, personPath] : [])].map(path => ({ path,
            properties: cohort ? path === areaId ? { id: areaStable } : path === project.id ? { id: projectStable, area: areaStable }
              : path === personPath ? { id: personId } : {} : {},
            malformed: false })),
          folders: ['Life/Projects', 'Life/Areas', ...(cohort ? ['Life/Contexts', 'Life/People'] : [])], incomplete: false });
        }
        return outputSchema.parse(await rpc(id, pluginId, method, input, signal));
      },
    } } });
    hosts.set(id, instance);
    return instance;
  };
  const cloud = host('icloud');
  const root = join(dirname(cloud.bb.storage.database().name), 'sync');
  const local = join(root, 'mirrors', project.source);
  const baseline = join(root, 'baselines', project.source);
  const worker = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY);
  t.after(async () => {
    releaseScan?.();
    try { await scan; } finally {
      for (const { harness } of [...hosts.values()].reverse()) await harness.lifecycle.dispose();
      await worker.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
  for (const folder of [local, baseline, join(remote, 'Life/Projects'), join(remote, 'Life/.obsidian')])
    await mkdir(folder, { recursive: true });
  await writeFile(join(remote, 'Life/.obsidian/app.json'), '{}');
  if (generated) {
    for (const [path, body] of Object.entries(generated)) {
      await mkdir(dirname(join(remote, path)), { recursive: true });
      await writeFile(join(remote, path), body);
    }
  } else {
    await writeFile(join(remote, project.id), note);
    if (areaId) {
      await mkdir(dirname(join(remote, areaId)), { recursive: true });
      await writeFile(join(remote, areaId), '# Synthetic Area\n');
    }
  }
  const initial = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY);
  try {
    await initial.ensure();
    await initial.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: join(directory, 'replica') }, opt: { nonInteractive: true } });
    await initial.run([...syncArguments('icloud:Vault', local, baseline, false), '--resync']);
    await writeFile(join(baseline, 'initialized'), '1', { mode: 0o600 });
  } finally { await initial.stop(); }

  const obsidian = host('obsidian', native ? {} : { desktopBinary: '/unused' });
  const gtd = host('gtd', { vaultId: project.source + '/Life' });
  let cloudState = { ...emptyState(), connected: true, mirrors: [{
    id: project.source, folder: { id: 'VmF1bHQ', name: 'Vault', ancestors: [] }, enabled: true,
    initialized: true, phase: 'ready', failure: null, blocker: null, lastSuccess: null,
  }] };
  await icloudPlugin(cloud.bb, {
    worker, repository: { load: async () => cloudState, save: async value => { cloudState = value; } },
  });
  let config = { revision: 1, vaultIds: [project.source], names: { [project.source]: 'Vault' } };
  await obsidianPlugin(obsidian.bb, { repository: { load: async () => config, save: async value => { config = value; } } });
  function status() { return cloud.harness.behavior.callRpc('status', null); }
  if (generated) {
    const binding = path => ({ path, hash: hash(generated[path]) });
    const { fingerprint } = await rpc('gtd', 'obsidian', 'gtdCohortIdentity', { vaultId: project.source, root: 'Life' });
    await gtdPlugin(gtd.bb, { cohortManifest: JSON.stringify({
      generation, vaultId: project.source, root: 'Life', projectsFolder: 'Projects', areasFolder: 'Areas', fingerprint,
      project: { ...binding(project.id), id: projectStable, renameTo: 'Life/Projects/Renamed.md' },
      area: { ...binding(areaId), id: areaStable }, context: { ...binding(contextPath), name: 'Errands' }, marker: binding(markerPath),
      areaActions: true, people: [{ ...binding(personPath), id: personId }], correspondence: true, ownedInventory: true,
    }) });
  } else await gtdPlugin(gtd.bb);
  assert.equal((await status()).mirrors[0].filesystem, 'ready');
  if (mode === 'direct') {
    const grant = await rpc('obsidian', 'icloud', 'mirrorDirectoryGrant', { mirrorId: project.source, revision: 1 });
    assert.equal(grant.directory, local);
  }
  return {
    note, saves, commits, changes, hooks, status, scanningFilesystem,
    syncCohort: () => gtd.harness.behavior.runCli(['cohort', 'sync']),
    writeReplica: body => writeFile(join(remote, project.id), body),
    readReplica: () => readFile(join(remote, project.id), 'utf8'),
    writeConflict: body => writeFile(join(local, project.id + '.icloud-conflict1'), body),
    readConflict: () => readFile(join(local, project.id + '.icloud-conflict1'), 'utf8'),
    gtd: (method, input, signal) => rpc('inbox-zero', 'gtd', method, input, signal),
    drain: () => gtd.harness.behavior.runSchedule('deliver-mutations'),
    retry: () => gtd.bb.storage.database().prepare('UPDATE gtd_mutations SET retry_at = 0').run(),
    operationId: requestId => obsidian.bb.storage.database().prepare('SELECT operation_id FROM note_change_requests WHERE request_id = ?').get(requestId)?.operation_id,
    releaseScan: async () => { releaseScan?.(); await scan; },
    scanAgain: () => cloud.harness.behavior.runSchedule('selected-folder-sync'),
    evidence: (operationId, path = project.id) => rpc('gtd', 'obsidian', 'noteEvidence',
      { vaultId: project.source, path, operationId, includeReceiptHash: true }),
    logs: () => JSON.stringify(obsidian.harness.inspection.logEntries),
    canonical: (path = project.id) => readFile(join(local, path), 'utf8'),
    async logical(path = project.id) {
      if (mode === 'direct') return this.canonical(path);
      const read = await rpc('obsidian', 'icloud', 'fileRead',
        { version: 1, revision: 1, mirrorId: project.source, path });
      assert.ok(read.ok, JSON.stringify(read));
      return Buffer.from(read.value.base64, 'base64').toString('utf8');
    },
    async holdScan() {
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      releaseScan = release.resolve;
      const run = worker.run.bind(worker);
      worker.run = async (...args) => {
        if (args[0][0] === 'bisync') {
          assert.ok(!args[0].includes('--resync'));
          started.resolve();
          await release.promise;
        }
        return run(...args);
      };
      scan = cloud.harness.behavior.runSchedule('selected-folder-sync');
      await Promise.race([started.promise, scan.then(() => assert.fail('Ordinary scan exited before the barrier'))]);
      const mirror = (await status()).mirrors[0];
      assert.equal(mirror.phase, 'running');
      assert.equal(mirror.filesystem, scanningFilesystem);
    },
  };
}
