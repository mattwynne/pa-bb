import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { registerReview } from '../review-registration.ts';

test('review tools share the BB round and wait for user approval before capture', async () => {
  const db = new DatabaseSync(':memory:');
  const rpcs = {}, tools = {};
  const accountId = 'u10203040', emailId = 'Mfixture';
  const target = { kind: 'area', source: 'fixture', id: 'Areas/School.md' };
  const message = { id: emailId, subject: 'Consent form', receivedAt: '2026-12-01T07:00:00Z',
    url: 'https://app.fastmail.com/mail/Archive/Tfixture.Mfixture?u=10203040', text: 'Consent form due Thursday' };
  const source = { accountId, emailId, mailboxIds: ['Inbox'], version: 'a'.repeat(64), identity: 'b'.repeat(64) };
  const context = { threadId: 'thr_fixture', signal: AbortSignal.timeout(5000) };
  let fixtureWrites = 0, filings = 0, allowed = false, durable = false, dispose, saved;
  const messages = [];
  registerReview({
    storage: { database: () => db, migrate: (db, sql) => sql.forEach(statement => db.exec(statement)) },
    sdk: { plugins: { async callRpc({ method, input }) {
      switch (method) {
        case 'inboxZeroFolders': return { accountId, folders: [{ id: 'Inbox', path: 'Inbox', inbox: true }, { id: 'Paperwork', path: 'Paperwork', inbox: false }] };
        case 'inboxZeroQueue':
          assert.deepEqual(input, { accountId, mailboxId: 'Inbox', order: 'newest', offset: 0 });
          return { ids: [emailId] };
        case 'inboxZeroEvidence': return { ...source, messages: [message] };
        case 'inboxZeroSourceState': return source;
        case 'inboxZeroOriginal': return { ...source, original: message };
        case 'inboxZeroArchive':
          assert.equal(input.filing, 'paperwork');
          assert.equal(input.destMailboxId, 'Paperwork');
          assert.deepEqual(input.expectedMailboxIds, ['Inbox']);
          assert.equal(input.reconcile, false);
          filings++;
          return 'confirmed';
        case 'listProjects': return { source: { id: 'fixture' }, projects: [], coverage: 'complete' };
        case 'listAreas': return { source: { id: 'fixture' }, areas: [{ id: target.id, title: 'School' }], coverage: 'complete' };
        case 'changeNoteAction':
          assert.deepEqual({ source: input.source, kind: input.kind, id: input.id }, target);
          assert.equal(input.change.operation, 'add');
          assert.equal(input.change.text, 'Return the consent form [Email 1](' + message.url + ')');
          fixtureWrites++;
          saved = input;
          return { outcome: 'uncertain' };
        case 'noteEvidence':
          assert.deepEqual(input, { vaultId: target.source, path: target.id, operationId: saved.operationId });
          return { hash: 'c'.repeat(64), receipt: durable ? 'saved_locally_pending_sync' : null };
        case 'readNoteActions':
          assert.deepEqual(input, target);
          return { version: 'c'.repeat(64), actions: [{ line: 1, text: saved.change.text }] };
        default: throw Error('SYNTHETIC_PRIVATE_UNEXPECTED_CALL');
      }
    } } },
    rpc: { register: (_, handlers) => Object.assign(rpcs, handlers) },
    agents: { registerTool: value => { tools[value.name] = value; } },
    cli: { register() {} },
    background: { schedule() {} },
    ui: { async requestInput({ rendererId, payload }) {
      assert.equal(rendererId, 'confirm-inbox-zero');
      if (payload.kind === 'recovery') {
        assert.equal(payload.preview.operationId, saved.operationId);
        assert.equal(payload.preview.observed, durable ? 'confirmed' : 'action_present');
        return allowed ? { outcome: 'submitted', value: true } : { outcome: 'cancelled' };
      }
      if (payload.kind === 'paperwork') {
        assert.equal(payload.preview.original.url, message.url);
        assert.deepEqual([payload.preview.from, payload.preview.to], ['Inbox', 'Paperwork']);
        return allowed ? { outcome: 'submitted', value: true } : { outcome: 'cancelled' };
      }
      assert.equal(payload.kind, 'capture');
      assert.equal(payload.action, 'Return the consent form');
      assert.equal(payload.targetTitle, 'School');
      assert.deepEqual(payload.decision.originals.map(mail => mail.url), [message.url]);
      return allowed ? { outcome: 'submitted', value: true } : { outcome: 'cancelled' };
    } },
    log: { warn(message) { messages.push(message); } },
    onDispose(fn) { dispose = fn; },
  }, { async get() { return { claudeScouting: false }; }, async experimental_set() {}, onChange() {} });
  const client = { experimental_caller: { kind: 'client' } };
  const agent = async input => JSON.parse(await tools.inbox_zero_review.execute(input, context));
  try {
    assert.throws(() => rpcs.reviewState(null, { experimental_caller: { kind: 'plugin', pluginId: 'fixture' } }), /Use the Inbox Zero panel/);
    await agent({ operation: 'start', scope: { accountId, mailboxId: 'Inbox', order: 'newest' } });
    for (let attempt = 0; attempt < 30 && rpcs.reviewState(null, client).mail[0]?.scout !== 'unavailable'; attempt++)
      await new Promise(resolve => setImmediate(resolve));
    assert.equal(rpcs.reviewState(null, client).mail[0]?.scout, 'unavailable');
    await agent({ operation: 'record', record: { emailId, findings: [{ summary: 'Consent form', sourceIds: [emailId] }] } });
    const { id, revision } = rpcs.reviewState(null, client).decisions[0];
    const capture = { operation: 'capture', capture: { id, revision, target, action: 'Return the consent form' } };
    assert.deepEqual(await agent(capture), { state: 'cancelled' });
    assert.equal(fixtureWrites, 0);
    allowed = true;
    const pending = await agent(capture);
    assert.equal(pending.decisions[0].outcome, 'uncertain');
    const recovery = { operationId: pending.recovery[0].operationId };
    const preview = await agent({ operation: 'inspect_recovery', recovery });
    assert.equal(preview.observed, 'action_present');
    allowed = false;
    assert.deepEqual(await agent({ operation: 'close_recovery', recovery }), { state: 'cancelled' });
    assert.equal(rpcs.reviewState(null, client).recovery[0].operationId, recovery.operationId);
    durable = true;
    allowed = true;
    const current = await agent({ operation: 'close_recovery', recovery });
    assert.equal(current.decisions[0].outcome, 'confirmed');
    assert.equal(current.mail[0].archive, undefined);
    assert.equal(fixtureWrites, 1);
    const correct = await agent({ operation: 'corrections', target });
    assert.deepEqual(correct.actions, [{ line: 1, text: saved.change.text }]);
    const file = { operation: 'file_paperwork', email: { emailId } };
    allowed = false;
    assert.deepEqual(await agent(file), { state: 'cancelled' });
    assert.equal(filings, 0);
    allowed = true;
    assert.equal((await agent(file)).mail[0].paperwork, 'confirmed');
    assert.equal(filings, 1);
    assert.doesNotMatch(messages.join('\n'), /SYNTHETIC_PRIVATE/);
  } finally { await dispose(); db.close(); }
});
