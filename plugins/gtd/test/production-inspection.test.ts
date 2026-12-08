import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import Database from 'better-sqlite3';
import { legacyRecoveryId, snapshotDigest } from '../adapters/cohort-handover.ts';
import { productionActionRegistry } from '../adapters/project-action-registry.ts';
import { productionInspectionBackup } from '../adapters/production-inspection.ts';
import { plugin } from '../server.ts';

const source = 'generated';
const target = { kind: 'project', source, id: 'Projects/Generated.md' };
const inbox = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
const sentinel = 'GENERATED_PRIVATE_BACKUP_CONTENT';
const hash = 'f'.repeat(64);

test('an online inspection backup preserves authority rows and holds every Inbox Zero path on a cold open', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gtd-inspection-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = new Database(join(directory, 'data.db'));
  t.after(() => db.close());
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  const original = createFakePluginHost({ pluginId: 'gtd' });
  await plugin({ ...original.bb, storage: { ...original.bb.storage, database: () => db } });
  t.after(() => original.harness.lifecycle.dispose());
  const registry = productionActionRegistry(db);
  const generation = randomUUID();
  const requestId = randomUUID();
  const operationId = randomUUID();
  const owner = { active: true, generation, source, root: '', projectsFolder: 'Projects', areasFolder: 'Areas',
    path: target.id, projectId: 'project-' + randomUUID(), fingerprint: hash, observation: 4,
    baseline: { hash, text: sentinel, actions: [] } };
  registry.put({ ...owner, attempt: { requestId, operationId, expectedHash: hash, text: sentinel, actions: [] } });
  registry.put({ ...owner, active: false, generation: randomUUID() });
  registry.recordScopeAccess(source, '', hash);
  db.prepare(`INSERT INTO gtd_production_requests VALUES (?, ?, ?, 'pending', ?, '{}', ?)`)
    .run(requestId, generation, hash, randomUUID(), operationId);
  db.prepare(`INSERT INTO gtd_production_requests VALUES (?, ?, ?, 'applied', ?, '{}', ?)`)
    .run(randomUUID(), generation, hash, randomUUID(), randomUUID());
  db.prepare(`INSERT INTO gtd_mutations (request_id, caller, command, scope, target, state, prepared, retry_at)
    VALUES (?, 'inbox-zero', '{}', ?, 'scope', 'pending', ?, 9007199254740991)`)
    .run(requestId, 'production:' + generation, sentinel);
  const previous = snapshotDigest(db, 'main');
  const backup = await original.harness.behavior.runCli(['ownership', 'backup']);
  const saved = JSON.parse(backup.stdout ?? '');
  assert.deepEqual(saved.receipt, { version: 1, kind: 'production_inspection', recoveryId: saved.recoveryId, digest: previous });
  assert.equal(saved.activeOwners, 1);
  assert.equal(saved.owners, 2);
  assert.equal(saved.pendingProduction, 1);
  assert.equal(saved.retainedAttempts, 1);
  assert.equal(saved.unsettledAdmissions, true);
  assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dirname(saved.path)), ['inspection.db']);
  assert.equal(legacyRecoveryId(db), undefined);
  assert.equal(snapshotDigest(db, 'main'), previous);

  const copy = join(directory, 'disposable.db');
  await copyFile(saved.path, copy);
  const inspection = new Database(copy, { fileMustExist: true });
  t.after(() => inspection.close());
  const sdk = t.mock.fn(async () => { throw new Error(sentinel); });
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'generated' }, sdk: { plugins: { callRpc: sdk } } });
  await plugin({ ...host.bb, storage: { ...host.bb.storage, database: () => inspection } },
    { cohortManifest: 'Forcing the disposable runtime does not override the inspection fence' });
  t.after(() => host.harness.lifecycle.dispose());
  const status = async () => JSON.parse((await host.harness.behavior.runCli(['ownership', 'recovery-status'])).stdout ?? '');
  const checked = await status();
  const { path: _path, recoveryId: _id, ...evidence } = saved;
  assert.deepEqual(checked, evidence);
  assert.deepEqual(host.harness.inspection.registrations.schedules, []);
  const link = { source, id: target.id, url: 'https://example.invalid/mail' };
  for (const [method, input] of [
    ['requestProjectCreation', { requestId, area: { source, id: 'Areas/Generated.md' }, projectId: target.id, name: 'Generated' }],
    ['addAction', { requestId: randomUUID(), target, text: sentinel }],
    ['changeAction', { requestId, action: { addedBy: requestId }, status: 'done' }],
    ['mutationOutcome', { requestId }], ['mutationCommitState', { requestId }],
    ['addCorrespondence', { ...link, title: 'Generated', operationId }],
    ['readCorrespondence', { source, id: target.id }], ['inspectReviewCorrespondence', { ...link, operationId }],
  ] as const) await assert.rejects(host.harness.behavior.callRpc(method, input, inbox), { code: 'conflict' });
  const change = { source, id: target.id, status: 'done', expectedHash: hash };
  for (const [method, input] of [
    ['inboxZeroPreviewStatus', change],
    ['inboxZeroPrepareStatus', change],
    ['inboxZeroApplyStatus', { planId: requestId }],
    ['inboxZeroCheckStatus', { planId: requestId }],
    ['inboxZeroReadCorrespondence', { source, id: target.id }],
  ] as const) {
    const call = host.harness.behavior.callRpc;
    await assert.rejects(call(method, input, inbox), { code: 'conflict' });
    await assert.rejects(call(method, input, { experimental_caller: { kind: 'plugin', pluginId: 'other' } }), { code: 'forbidden' });
    await assert.rejects(call(method, input, { experimental_caller: { kind: 'client' } }), { code: 'forbidden' });
    await assert.rejects(call(method, {}, inbox), { code: 'invalid_input' });
  }
  const { status: _status, ...assignment } = change;
  await assert.rejects(host.harness.behavior.callRpc('inboxZeroPreviewStatus', { ...assignment, areaPath: null }, inbox),
    { code: 'handler_error', message: 'Choose a project status.' });
  for (const verb of ['backup', 'sync', 'resume', 'adopt-home', 'recover']) {
    const reply = await host.harness.behavior.runCli(['ownership', verb]);
    assert.notEqual(reply.exitCode, 0);
  }
  assert.equal(sdk.mock.callCount(), 0);
  assert.equal(snapshotDigest(inspection, 'main', 'gtd_production_inspection'), previous);

  inspection.exec('CREATE TABLE gtd_cohort_handover (state TEXT)');
  assert.equal(snapshotDigest(inspection, 'main', 'gtd_production_inspection'), previous);
  assert.deepEqual(await status(), { state: 'fenced', verification: 'unverified' });
  await assert.rejects(host.harness.behavior.callRpc('inboxZeroCheckStatus', { planId: requestId }, inbox), { code: 'conflict' });
  inspection.exec('DROP TABLE gtd_cohort_handover');
  assert.deepEqual(await status(), checked);
  inspection.prepare("DELETE FROM gtd_production_requests WHERE state = 'applied'").run();
  assert.deepEqual(await status(), { state: 'fenced', verification: 'unverified' });
  inspection.exec('DROP TABLE gtd_production_inspection');
  const orphan = createFakePluginHost({ pluginId: 'gtd', sdk: { plugins: { callRpc: sdk } } });
  await plugin({ ...orphan.bb, storage: { ...orphan.bb.storage, database: () => inspection } });
  t.after(() => orphan.harness.lifecycle.dispose());
  await assert.rejects(orphan.harness.behavior.callRpc('mutationOutcome', { requestId }, inbox), { code: 'conflict' });
  assert.equal(sdk.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), new RegExp(sentinel));
});

test('holds a changed or replaced source before publishing an inspection file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gtd-inspection-change-'));
  const path = join(directory, 'data.db');
  const db = new Database(path);
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  db.exec('CREATE TABLE authority(value); INSERT INTO authority VALUES (1)');
  const backup = productionInspectionBackup(db);
  const copy = db.backup.bind(db);
  const change = t.mock.method(db, 'backup', async (...args: Parameters<typeof db.backup>) => {
    const result = await copy(...args);
    db.exec('INSERT INTO authority VALUES (2)');
    return result;
  });
  await assert.rejects(backup(), { reason: 'source_changed' });
  change.mock.restore();
  assert.deepEqual(await readdir(directory), ['data.db']);
  db.exec('CREATE TABLE gtd_cohort_handover (state TEXT)');
  await assert.rejects(backup(), { reason: 'source_changed' });
  db.exec('DROP TABLE gtd_cohort_handover');
  await rename(path, join(directory, 'original.db'));
  await copyFile(join(directory, 'original.db'), path);
  await assert.rejects(backup(), { reason: 'source_changed' });
  assert.deepEqual((await readdir(directory)).sort(), ['data.db', 'original.db']);
});
