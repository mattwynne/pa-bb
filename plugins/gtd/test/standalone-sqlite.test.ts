import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import { standaloneStore } from '../adapters/standalone-sqlite.ts';

test('status, receipt, and delivery commit together and late move settlement advances only the confirmed path', () => {
  const db = new Database(':memory:');
  try {
    const store = standaloneStore(db);
    const source = 'generated';
    const path = 'Projects/Active/Paint the bench.md';
    const destination = 'Projects/Done/Paint the bench.md';
    const id = 'project-' + randomUUID(), generation = randomUUID();
    const done = { requestId: randomUUID(), projectId: id, status: 'done', origin: 'gtd' } as const;
    const reopen = { ...done, requestId: randomUUID(), status: 'active' } as const;
    assert.equal(store.importCatalog({ source, root: '', projectsFolder: 'Projects', areasFolder: 'Areas' }, 'reviewed', () => [{
      project: { id, title: 'Paint the bench', status: 'active' }, generation, path, companion: true,
    }]), true);
    db.exec(`CREATE TRIGGER refuse_delivery BEFORE INSERT ON gtd_standalone_delivery
      BEGIN SELECT RAISE(ABORT, 'generated transaction failure'); END;`);
    assert.throws(() => store.command(done), /generated transaction failure/);
    assert.equal(store.byId(id)?.project.status, 'active');
    assert.equal(store.statusRequest(done.requestId), undefined);
    db.exec('DROP TRIGGER refuse_delivery');
    const accepted = store.command(done);
    assert.equal(accepted.state, 'committed');
    const planId = randomUUID();
    store.attachPlan(id, path, destination, 'done', planId);
    assert.equal(store.command(reopen).state, 'committed');
    assert.deepEqual(store.command(done), accepted);
    assert.equal(store.byId(id)?.project.status, 'active');
    assert.equal(store.deliveryFor(id)?.planId, planId);

    store.settlePlan(generation, planId, destination, true, true);
    assert.deepEqual(store.moveOutcome(planId), { state: 'links_verified', operationId: planId, moveOutcome: 'moved_locally_pending_sync' });
    assert.equal(store.byId(id)?.path, destination);
    assert.equal(store.byId(id)?.project.status, 'active');
    assert.equal(store.resolve({ source, id: path })?.project.id, id);
    assert.equal(store.deliveryFor(id)?.planId, null);
    assert.throws(() => store.settlePlan(generation, planId, destination, true, true), /Unrelated Project move/);
    assert.equal(store.command({ ...done, status: 'active' }).state, 'blocked');
  } finally { db.close(); }
});

test('a previously accepted provider operation cannot rebind the Project on a later trip', () => {
  const db = new Database(':memory:');
  try {
    const store = standaloneStore(db);
    const path = 'Projects/Active/Paint the bench.md';
    const destination = 'Projects/Done/Paint the bench.md';
    const id = 'project-' + randomUUID(), generation = randomUUID();
    store.importCatalog({ source: 'generated', root: '', projectsFolder: 'Projects', areasFolder: 'Areas' }, 'reviewed', () => [{
      project: { id, title: 'Paint the bench', status: 'active' }, generation, path, companion: false,
    }]);
    const inbound = { requestId: randomUUID(), projectId: id, status: 'done', origin: 'obsidian' } as const;
    assert.equal(store.acceptMove(inbound, path, destination, () => undefined, () => {}).state, 'committed');
    store.command({ requestId: randomUUID(), projectId: id, status: 'active', origin: 'gtd' });
    const planId = randomUUID();
    store.attachPlan(id, destination, path, 'active', planId);
    store.settlePlan(generation, planId, path, true, false);
    const latest = store.byId(id);
    const unexpectedBinding = () => assert.fail('A repeated origin cannot write the binding');
    assert.deepEqual(store.acceptMove(inbound, path, destination, () => undefined, unexpectedBinding),
      { state: 'already_recorded', status: 'done' });
    assert.equal(store.acceptMove({ ...inbound, status: 'active' }, path, destination, () => undefined, unexpectedBinding).state, 'blocked');
    assert.deepEqual(store.byId(id), latest);
    assert.equal(store.deliveryFor(id), undefined);
  } finally { db.close(); }
});

test('verified inbound movement replaces an undelivered plan atomically and queues only the latest projection', () => {
  const db = new Database(':memory:');
  try {
    const store = standaloneStore(db);
    const path = 'Projects/Active/Paint the bench.md';
    const destination = 'Projects/Done/Paint the bench.md';
    const id = 'project-' + randomUUID(), generation = randomUUID();
    store.importCatalog({ source: 'generated', root: '', projectsFolder: 'Projects', areasFolder: 'Areas' }, 'reviewed', () => [{
      project: { id, title: 'Paint the bench', status: 'active' }, generation, path, companion: false,
    }]);
    store.command({ requestId: randomUUID(), projectId: id, status: 'done', origin: 'gtd' });
    const planId = randomUUID();
    store.attachPlan(id, path, destination, 'done', planId);
    store.command({ requestId: randomUUID(), projectId: id, status: 'active', origin: 'gtd' });
    const inbound = { requestId: randomUUID(), projectId: id, status: 'done', origin: 'obsidian' } as const;
    assert.equal(store.acceptMove(inbound, path, destination, () => undefined, () => assert.fail('Plan still active')).state, 'held');
    const retire = (id: string) => { assert.equal(id, planId); return destination; };
    assert.throws(() => store.acceptMove(inbound, path, destination, retire, () => { throw new Error('Generated binding failure'); }),
      /Generated binding failure/);
    assert.equal(store.byId(id)?.path, path);
    assert.equal(store.deliveryFor(id)?.planId, planId);
    assert.equal(store.statusRequest(inbound.requestId), undefined);
    assert.equal(store.moveOutcome(planId), undefined);
    assert.equal(store.acceptMove(inbound, path, destination, retire, accepted => assert.equal(accepted, planId)).state, 'unchanged');
    assert.equal(store.byId(id)?.path, destination);
    assert.equal(store.byId(id)?.project.status, 'active');
    assert.deepEqual(store.deliveryFor(id), { projectId: id, planId: null, status: 'active', state: 'pending' });
    assert.equal(store.moveOutcome(planId)?.moveOutcome, 'not_moved');
  } finally { db.close(); }
});
