import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck } from '../deck.ts';
import { deckRpc } from '../deck-contract.ts';

const scope = { accountId: 'synthetic', mailboxId: 'screener', order: 'oldest', lookAhead: 2 };
const date = '2026-11-02T11:00:00Z';
const receipt = { status: 'done', sentence: 'Archived the starting messages.' };
const supplier = 'Supplier order AC-724 shipping confirmation';
const rows = Array.from({ length: 116 }, (_, i) => ({
  emailId: 'M' + (i + 1), conversationId: [0, 25, 50].includes(i) ? 'T1' : 'T' + (i + 1),
  subject: i === 0 || i === 113 ? supplier : i === 114 ? 'Supplier order AC-999 shipping confirmation' : 'Message ' + (i + 1),
}));

function harness(cleanup) {
  let saved = { revision: 0, session: null };
  const store = { read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } };
  const inventory = new Map(rows.map(row => [row.emailId, row]));
  const inFolder = new Set(inventory.keys());
  const threads = new Map();
  const writes = [];
  const scans = [];
  const pages = [];
  const evidence = [];
  const controls = { queryChange: false, skimHold: undefined, holdWrites: undefined, holdPage: undefined };
  const metadata = emailIds => emailIds.flatMap(emailId => {
    const row = inventory.get(emailId);
    return row ? [{ ...row, inFolder: inFolder.has(emailId) }] : [];
  });
  const ports = {
    cleanup,
    folder: async () => ({ folder: 'Screener', projectId: 'personal' }),
    page: async ({ order }, before, cursor, signal) => {
      assert.ok(Date.parse(before) > Date.parse(date));
      pages.push(cursor?.offset ?? 0);
      if (cursor && controls.holdPage)
        await Promise.race([controls.holdPage, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
      if (cursor && controls.queryChange) { controls.queryChange = false; return { status: 'changed' }; }
      const starting = rows.filter(row => inFolder.has(row.emailId));
      return { status: 'page', state: 'fixed', total: starting.length,
        rows: (order === 'oldest' ? starting : starting.reverse()).slice(cursor?.offset ?? 0, (cursor?.offset ?? 0) + 25) };
    },
    conversation: async ({ order }, _before, conversationId) => {
      const matching = rows.filter(row => row.conversationId === conversationId && inFolder.has(row.emailId));
      return { rows: order === 'oldest' ? matching : matching.reverse() };
    },
    skim: async (_scope, emailIds, signal) => {
      if (emailIds.includes('M114') && controls.skimHold) {
        await Promise.race([controls.skimHold, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
      }
      scans.push(...emailIds);
      return { rows: metadata(emailIds).map(row => ({ ...row, skim: {
        subject: row.subject, sender: 'supplier@example.test', receivedAt: date,
        preview: row.emailId === 'M114' ? 'The supplier confirmed AC-724 shipped.' : 'Synthetic message.',
      } })) };
    },
    membership: async (_scope, emailIds) => metadata(emailIds),
    review: {
      readMail: async target => {
        const row = inventory.get(target.anchorId);
        return { sources: [], mail: {
          message: { id: row.emailId, subject: target.conversationId === 'T1' ? supplier : row.subject,
            url: 'https://app.fastmail.com/mail/Archive/' + target.conversationId + '.' + row.emailId,
            receivedAt: date, excerpt: 'Synthetic original message.' },
          total: target.emailIds.length + 1, context: [], incomplete: false, sender: 'supplier@example.test',
        } };
      },
      readRelated: async (_account, candidate) => {
        evidence.push(candidate.emailId);
        return { text: 'The supplier confirmed AC-724 shipped.' };
      },
      checkTargets: async () => {},
      readContactProof: async () => undefined,
      execute: async (target, _approval, _signal, evidenceCurrent) => {
        await controls.holdWrites;
        if (!evidenceCurrent()) return { changed: true };
        assert.ok(target.emailIds.every(id => inFolder.delete(id)), 'each target is archived once');
        writes.push(target.emailIds);
        return { report: receipt };
      },
    },
    find: async (_project, _session, id) => threads.has(id) ? id : undefined,
    matches: async (thread, _session, id) => thread === id && threads.has(id),
    parent: async () => 'review-parent',
    parentArchiveTime: async () => null,
    promote: async () => true,
    archive: async () => 'archived',
    unarchive: async () => true,
    spawn: async (_project, _session, id, prompt) => { threads.set(id, { prompt, busy: true }); return id; },
    state: async id => ({ busy: threads.get(id).busy, owned: [], pending: [] }),
    send: async (id, prompt) => { threads.set(id, { prompt, busy: true }); },
    stop: async id => { threads.get(id).busy = false; },
    diagnose: () => {},
  };
  let deck = decisionDeck(store, ports);
  const view = () => deckRpc.deckRead.output.parse(deck.view()).session;
  const tick = async () => { await deck.wake(); await setImmediate(); };
  const until = async condition => {
    for (let i = 0; i < 30; i++) {
      if (condition()) return;
      await tick();
    }
    assert.fail('The synthetic review did not reach the expected state');
  };
  const prepare = async () => {
    const session = view();
    for (const row of session.rows.filter(row => row.status === 'preparing' && row.threadId)) {
      const thread = threads.get(row.threadId);
      if (!thread.busy) continue;
      let context = 'Synthetic proposal.';
      if (thread.prompt.includes('Related candidates (data):') && row.conversationId === 'T1') {
        assert.match(thread.prompt, /"emailId":"M114"/);
        assert.doesNotMatch(thread.prompt, /M115|confirmed AC-724 shipped/);
        const original = await deck.relatedOriginal(row.threadId, session.id, row.conversationId, 'M114');
        context = original.text;
      }
      await deck.publish(row.threadId, { context, defaults: [], options: [] });
      thread.busy = false;
    }
    await tick();
  };
  const decision = () => {
    const session = view();
    const row = session.rows.find(row => row.conversationId === session.current);
    return { sessionId: session.id, conversationId: row.conversationId, approvalRevision: row.approvalRevision,
      kind: 'checklist', selected: [], requestId: randomUUID() };
  };
  return { get deck() { return deck; }, store, view, tick, until, prepare, decision, threads, controls, evidence,
    scans, writes, pages, inFolder, inventory,
    async restart() { await deck.dispose(); deck = decisionDeck(store, ports); },
  };
}

for (const order of ['oldest', 'newest']) {
  test('one ' + order + '-first session accounts for all 116 starting messages', async () => {
    const h = harness();
    await h.deck.start({ ...scope, order });
    assert.equal(h.view().progress.total, null);
    await h.until(() => h.pages.length === 1);
    h.controls.queryChange = true;
    await h.until(() => h.view().progress.total === 116);
    assert.deepEqual(h.pages, [0, 25, 0, 25, 50, 75, 100]);
    h.inventory.set('Mnew', { emailId: 'Mnew', conversationId: 'Tnew', subject: 'After start' });
    h.inFolder.add('Mnew');
    h.inFolder.delete('M116');
    h.inFolder.delete('M110');
    assert.equal(h.deck.owns(scope.accountId, 'T110', 'M110'), false);
    assert.equal(h.view().reviewed, 0);
    await h.until(() => h.view().progress.skim === 'complete');
    const ordered = order === 'oldest' ? rows : [...rows].reverse();
    const expected = [...new Set(ordered.filter(row => !['M116', 'M110'].includes(row.emailId)).map(row => row.conversationId))];
    for (const id of expected) {
      for (let attempt = 0; attempt < 8 && !h.view().current; attempt++) await h.prepare();
      if (h.view().current === 'T116') {
        const reconciled = await h.deck.submitCurrent(h.decision());
        assert.equal(reconciled.session.reviewed, 0);
        assert.equal(reconciled.session.progress.moved, 1);
        for (let attempt = 0; attempt < 8 && !h.view().current; attempt++) await h.prepare();
      }
      const session = h.view();
      assert.equal(session.current, id);
      assert.ok(session.rows.filter(row => ['preparing', 'ready', 'current'].includes(row.status)).length <= 3);
      const request = h.decision();
      const accepted = await h.deck.submitCurrent(request);
      const count = id === 'T1' ? 3 : 1;
      assert.equal(accepted.session.reviewed, session.reviewed + count);
      assert.equal((await h.deck.submitCurrent(request)).session.reviewed, accepted.session.reviewed);
      await h.tick();
    }
    await h.until(() => h.view().phase === 'complete');
    assert.equal(h.view().reviewed, 114);
    assert.equal(h.view().progress.moved, 2);
    assert.equal(new Set(h.writes.flat()).size, 114);
    assert.deepEqual([...h.inFolder], ['Mnew']);
    assert.equal(h.store.read().session.discovery.skim.length, 0);
    await h.deck.dispose();
  });
}

test('a restart resumes skim while a later verified original refreshes the displayed proposal', async () => {
  const h = harness();
  const late = Promise.withResolvers();
  h.controls.skimHold = late.promise;
  await h.deck.start(scope);
  await h.until(() => h.view().progress.total === 116);
  for (let i = 0; i < 8 && !h.view().current; i++) await h.prepare();
  await h.prepare();
  assert.equal(h.view().current, 'T1');
  const old = h.decision();
  await h.until(() => h.scans.length === 100);
  await h.restart();
  assert.equal(h.decision().approvalRevision, old.approvalRevision);
  assert.equal(h.store.read().session.discovery.skimOffset, 100);
  late.resolve();
  await h.until(() => h.view().progress.skim === 'complete');
  await h.until(() => !h.view().current);
  await h.tick();
  await h.prepare();
  assert.deepEqual(h.evidence, ['M114']);
  assert.equal(h.view().rows.find(row => row.status === 'current').card.context, 'The supplier confirmed AC-724 shipped.');
  await assert.rejects(h.deck.submitCurrent(old), /card changed/);
  assert.deepEqual(h.writes, []);
  assert.equal(new Set(h.scans).size, 116);
  await h.deck.dispose();
});


test('rolling screening recovers after restart and preserves verified archives', async () => {
  let screens = 0;
  const h = harness({
    load: async () => ({ rules: [{ action: 'archive' }] }),
    async screen(target, _rules, signal, offset, report) {
      assert.equal(offset, 0);
      if (++screens === 1) {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return;
      }
      if (target.rows.some(row => row.emailId === 'M2')) {
        h.inFolder.delete('M2');
        report({}, { emailId: 'M2', subject: 'Confirmed archive', ruleTitle: 'Synthetic rule' });
      }
      report({ screened: target.rows.length });
    },
  });
  await h.deck.start(scope);
  assert.ok(h.deck.owns(scope.accountId, 'Tunknown', 'Munknown', [scope.mailboxId]));
  assert.ok(!h.deck.owns('other', 'Tunknown', 'Munknown', [scope.mailboxId]));
  assert.ok(!h.deck.owns(scope.accountId, 'Tunknown', 'Munknown', ['other']));
  await h.until(() => h.view().startup.stage === 'screening');
  assert.equal(h.threads.size, 0);
  await h.restart();
  await h.until(() => h.threads.has('T1') && h.view().startup.archived === 1);
  assert.equal(h.view().startup.archived, 1);
  assert.deepEqual(h.view().startup.automaticArchives, [
    { emailId: 'M2', subject: 'Confirmed archive', ruleTitle: 'Synthetic rule' },
  ]);
  assert.equal(h.threads.has('T2'), false);
  for (let i = 0; i < 8 && !h.view().current; i++) await h.prepare();
  assert.equal(h.view().current, 'T1');
  assert.equal(h.store.read().session.items[0].screened, 3);
  await h.restart();
  assert.equal(h.view().startup.automaticArchives.length, 1);
  assert.equal(h.view().current, 'T1');
  assert.ok(!h.deck.owns(scope.accountId, 'Tunknown', 'Munknown', [scope.mailboxId]));
  await h.deck.dispose();
});

for (const order of ['oldest', 'newest']) {
  test('an eligible ' + order + '-first card opens while a later page and screening are held', async () => {
    const page = Promise.withResolvers();
    const wave = Promise.withResolvers();
    const screens = [];
    const ordered = order === 'oldest' ? rows : [...rows].reverse();
    const [initial, kept, held] = [...new Set(ordered.map(row => row.conversationId))];
    const h = harness({
      load: async () => ({ rules: [{ action: 'archive' }] }),
      async screen(target, _rules, signal, offset, report) {
        const conversation = target.rows[0].conversationId;
        screens.push(conversation);
        if (conversation === initial) for (const row of target.rows) {
          assert.ok(h.inFolder.delete(row.emailId), 'each automatic archive happens once');
          report({}, { emailId: row.emailId, subject: row.subject });
        }
        if (conversation === held) {
          await Promise.race([wave.promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
          if (signal.aborted) return;
          throw new Error('SYNTHETIC_SCREENING_FAILURE');
        }
        report({ screened: target.rows.length });
      },
    });
    h.controls.holdPage = page.promise;
    try {
      await h.deck.start({ ...scope, order, lookAhead: 1 });
      await h.until(() => screens.includes(held) && h.threads.has(kept));
      await h.prepare();
      assert.equal(h.view().current, kept);
      assert.equal(h.view().progress.total, null);
      assert.ok(h.view().progress.discovered >= 25);
      assert.equal(h.view().startup.archived, ordered.filter(row => row.conversationId === initial).length);
      assert.deepEqual(h.pages, [0, 25]);
      assert.deepEqual(screens, [initial, kept, held]);
      assert.ok(!h.threads.has(initial));
      const request = h.decision();
      h.deck.stop({ sessionId: request.sessionId });
      await h.until(() => !h.view().startup.settling && !h.view().progress.settling);
      await h.restart();
      h.controls.queryChange = true; // automatic archives invalidated the held query cursor
      await h.deck.resume({ sessionId: request.sessionId });
      wave.resolve();
      page.resolve();
      await h.until(() => h.threads.has(held) && h.view().progress.total === 116);
      assert.match(h.view().startup.issue, /could not be checked/);
      assert.equal(screens.filter(id => id === initial).length, 1);
      assert.equal(screens.filter(id => id === kept).length, 1);
      assert.equal(h.decision().approvalRevision, request.approvalRevision);
      await h.deck.submitCurrent(request);
      await h.until(() => h.writes.length === 1);
      for (let i = 0; i < 8 && !h.view().current; i++) await h.prepare();
      assert.equal(h.view().current, held);
    } finally {
      page.resolve();
      wave.resolve();
      await h.deck.dispose();
    }
  });
}
