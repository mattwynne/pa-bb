import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { registerCommands } from '../command-registration.ts';
import { reviewCommandService } from '../commands.ts';
import { emptyReview, sqliteReviewStore } from '../review-state.ts';
import { bulletin, accountId, folder } from '../features/support/fixture.mjs';

test('agent and panel share preview, declined approval, exact archive and guarded diagnostics', async () => {
  const db = new DatabaseSync(':memory:');
  const store = sqliteReviewStore({ database: () => db, migrate: (db, sql) => sql.forEach(statement => db.exec(statement)) });
  const emailId = bulletin.id;
  const { text: _text, ...original } = bulletin;
  const source = { accountId, emailId, mailboxIds: [folder], version: 'a'.repeat(64), identity: 'b'.repeat(64) };
  store.save({ ...emptyReview(), selected: { accountId, mailboxId: folder, order: 'oldest' }, round: 'fixture',
    batch: 'ready', visible: [emailId],
    sources: { ['mail:' + accountId]: { ['mail:' + emailId]: { scout: 'complete', originals: [original], mailboxId: folder, commandReview: true } } } });
  let dispatches = 0;
  let allow = false;
  let refuseRead = false;
  let calls;
  let agent;
  const diagnostics = [];
  const review = { readSource: async () => source, readOriginal: async () => ({ ...source, original }),
    diagnose: (...labels) => diagnostics.push(labels.join(' ')) };
  const commands = reviewCommandService(store, run => Promise.resolve().then(run), review, {
    async routing() { return []; },
    async resolve(_, draft) {
      assert.equal(draft.kind, 'archive');
      if (refuseRead) throw new Error('SYNTHETIC_PRIVATE_BODY', { cause: { token: 'SYNTHETIC_PRIVATE_TOKEN' } });
      return { card: { state: 'ready', details: { title: 'Archive', fields: [{ label: 'Fastmail folder', before: folder, after: 'Archive' }],
        originals: [original] } }, plan: { kind: 'archive', resource: emailId, input: {},
        archive: { ...source, filing: 'review', expectedMailboxIds: [folder] } } };
    },
    async write() { dispatches++; return 'confirmed'; },
    async check() { throw new Error('Unexpected check'); },
  });
  registerCommands({
    rpc: { register(_contract, handlers) { calls = handlers; } },
    agents: { registerTool(tool) { agent = tool; } },
    ui: { async requestInput({ rendererId, payload }) {
      assert.equal(rendererId, 'confirm-inbox-zero-commands');
      assert.deepEqual(payload.preview.commands[0].details.originals, [original]);
      assert.equal(dispatches, 0);
      return allow ? { outcome: 'submitted', value: true } : { outcome: 'cancelled' };
    } },
    log: { warn: message => diagnostics.push(message) },
  }, commands);
  const context = { threadId: 'thr_synthetic', signal: AbortSignal.timeout(3000) };
  const client = { experimental_caller: { kind: 'client' } };
  const ref = { emailId };
  try {
    assert.throws(() => calls.reviewCommands(ref, { experimental_caller: { kind: 'plugin' } }), /Use the Inbox Zero review panel/);
    const list = await calls.reviewCommands(ref, client);
    assert.deepEqual(JSON.parse(await agent.execute({ operation: 'list', ref }, context)), list);
    const selection = { ref, choices: [{ key: list.commands[0].key }] };
    const panel = await calls.reviewCommandPreview(selection, client);
    assert.deepEqual(JSON.parse(await agent.execute({ operation: 'preview', selection }, context)), panel);
    assert.deepEqual(JSON.parse(await agent.execute({ operation: 'approve', selection }, context)), { state: 'cancelled' });
    assert.equal(dispatches, 0);
    refuseRead = true;
    assert.equal((await calls.reviewCommands(ref, client)).commands[0].state, 'unavailable');
    assert.match(diagnostics.join('\n'), /commands_preview unavailable/);
    assert.doesNotMatch(diagnostics.join('\n'), /SYNTHETIC_PRIVATE/);
    refuseRead = false;
    allow = true;
    assert.equal(JSON.parse(await agent.execute({ operation: 'approve', selection }, context))[0].state, 'confirmed');
    assert.equal(dispatches, 1);
    assert.equal(store.read().sources['mail:' + accountId]['mail:' + emailId].archive.status, 'confirmed');
  } finally { db.close(); }
});
