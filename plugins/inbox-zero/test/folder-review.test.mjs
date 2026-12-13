import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck } from '../deck.ts';
import { deckRpc } from '../deck-contract.ts';

const scope = { accountId: 'synthetic', mailboxId: 'screener' };
const inbox = { accountId: 'synthetic', mailboxId: 'inbox' };
const date = '2026-11-02T11:00:00Z';
const supplier = 'Supplier order AC-724 shipping confirmation';
const rows = Array.from({ length: 116 }, (_, i) => ({
  emailId: 'M' + (i + 1), conversationId: [0, 25, 50].includes(i) ? 'T1' : 'T' + (i + 1),
  subject: i === 0 || i === 113 ? supplier : i === 114 ? 'Supplier order AC-999 shipping confirmation' : 'Message ' + (i + 1),
}));

function harness(cleanup, { plain = false } = {}) {
  let saved = { revision: 0, session: null };
  const store = { read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } };
  // Plain fixtures have no related supplier mail, so only the tested change affects freshness.
  const inventory = new Map(rows.map(row => [row.emailId, plain && /Supplier/.test(row.subject) && row.emailId !== 'M1'
    ? { ...row, subject: 'Message ' + row.emailId.slice(1) } : row]));
  const inFolder = new Set(inventory.keys());
  const threads = new Map();
  const writes = [];
  const scans = [];
  const pages = [];
  const evidence = [];
  const reopened = [];
  const parents = [];
  const archived = new Set();
  const controls = { queryChange: false, skimHold: undefined, holdWrites: undefined, holdPage: undefined, executing: undefined };
  const metadata = emailIds => emailIds.flatMap(emailId => {
    const row = inventory.get(emailId);
    return row ? [{ ...row, inFolder: inFolder.has(emailId) }] : [];
  });
  const abortable = (promise, signal) => Promise.race([promise,
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
  const ports = {
    cleanup,
    folder: async ({ mailboxId }) => ({ folder: mailboxId === 'inbox' ? 'Inbox' : 'Screener', projectId: 'personal', inbox: mailboxId === 'inbox' }),
    page: async (mailbox, before, cursor, signal) => {
      assert.ok(Date.parse(before) > Date.parse(date));
      pages.push(cursor?.offset ?? 0);
      if (cursor && controls.holdPage) await abortable(controls.holdPage, signal);
      if (cursor && controls.queryChange) { controls.queryChange = false; return { status: 'changed' }; }
      const starting = mailbox.mailboxId === 'inbox' ? [] : [...inventory.values()].filter(row => inFolder.has(row.emailId));
      return { status: 'page', state: 'fixed', total: starting.length, rows: starting.slice(cursor?.offset ?? 0, (cursor?.offset ?? 0) + 25) };
    },
    conversation: async (_mailbox, _before, conversationId) =>
      ({ rows: [...inventory.values()].filter(row => row.conversationId === conversationId && inFolder.has(row.emailId)) }),
    skim: async (_mailbox, emailIds, signal) => {
      if (emailIds.includes('M114') && controls.skimHold) await abortable(controls.skimHold, signal);
      scans.push(...emailIds);
      return { rows: metadata(emailIds).map(row => ({ ...row, skim: {
        subject: row.subject, sender: 'supplier@example.test', receivedAt: date,
        preview: row.emailId === 'M114' && !plain ? 'The supplier confirmed AC-724 shipped.' : 'Synthetic message.',
      } })) };
    },
    membership: async (_mailbox, emailIds) => metadata(emailIds),
    review: {
      readMail: async target => {
        const row = inventory.get(target.anchorId);
        return { sources: target.emailIds.filter(id => inFolder.has(id)).map(emailId => ({ emailId })), mail: {
          message: { id: row.emailId, subject: target.conversationId === 'T1' ? supplier : row.subject,
            url: 'https://app.fastmail.com/mail/Archive/' + target.conversationId + '.' + row.emailId,
            receivedAt: date, excerpt: 'Synthetic original message.' },
          total: target.emailIds.length, context: [], incomplete: false, sender: 'supplier@example.test',
        } };
      },
      readRelated: async (_account, candidate) => {
        evidence.push(candidate.emailId);
        return { text: 'The supplier confirmed AC-724 shipped.' };
      },
      archiveSource: async (_target, before, after) => JSON.stringify(before) === JSON.stringify(after),
      archive: async ({ emailId }, _mailbox, signal) => {
        controls.executing?.resolve();
        if (controls.holdWrites) await abortable(controls.holdWrites, signal);
        assert.ok(inFolder.delete(emailId), 'each target is archived once');
        writes.push(emailId);
        return 'confirmed';
      },
    },
    checklist: async () => [],
    progress: async keys => Object.fromEntries(keys.map(key => [key, { done: 0, total: 0 }])),
    find: async (_project, _session, id) => threads.has(id) ? id : undefined,
    matches: async (thread, _session, id) => thread === id && threads.has(id),
    parent: async () => { parents.push('review-parent'); await setImmediate(); return 'review-parent'; },
    reopen: async thread => { reopened.push(thread); archived.delete(thread); return true; },
    archive: async () => 'archived',
    spawn: async (_project, _session, id, prompt, _subject, parent) => { threads.set(id, { prompt, busy: true, parent }); return id; },
    state: async id => ({ busy: threads.get(id).busy, pending: [], ...(archived.has(id) ? { archived: true } : {}) }),
    send: async (id, prompt) => { threads.set(id, { ...threads.get(id), prompt, busy: !prompt.includes('Approved plan (data)') }); },
    diagnose: () => {},
  };
  let deck = decisionDeck(store, ports);
  const view = () => {
    const value = deck.view();
    assert.deepEqual(value, JSON.parse(JSON.stringify(value)), 'the BB RPC accepts only JSON values');
    return deckRpc.deckRead.output.parse(value).session;
  };
  const tick = async () => { await deck.wake(); await setImmediate(); };
  const until = async (condition, limit = 40) => {
    for (let i = 0; i < limit; i++) {
      if (condition()) return;
      await tick();
    }
    assert.fail('The synthetic review did not reach the expected state');
  };
  const prepare = async () => {
    const session = view();
    for (const row of session.conversations.filter(row => row.status === 'preparing' && row.threadId)) {
      const thread = threads.get(row.threadId);
      if (!thread.busy || archived.has(row.threadId)) continue;
      await deck.ready(row.threadId, session.id, row.conversationId, { brief: 'Synthetic plan.', archive: true });
      thread.busy = false;
    }
    await tick();
  };
  const ready = async () => { for (let i = 0; i < 10 && !view().current; i++) await prepare(); };
  const decision = () => {
    const session = view();
    const row = session.conversations.find(row => row.conversationId === session.current);
    return { sessionId: session.id, conversationId: row.conversationId, fingerprint: row.card.plan.fingerprints.archive, archive: true, requestId: randomUUID() };
  };
  return { get deck() { return deck; }, store, view, tick, until, prepare, ready, decision, threads, controls, evidence,
    scans, writes, pages, inFolder, inventory, reopened, archived, parents,
    async restart() { await deck.dispose(); deck = decisionDeck(store, ports); },
  };
}

test('one oldest-first review accounts for every starting conversation and checks for new mail when reopened', async () => {
  const h = harness(undefined, { plain: true });
  await h.deck.start(scope);
  assert.equal(h.view().counts.complete, false);
  await h.until(() => h.pages.length === 1);
  h.controls.queryChange = true;
  await h.until(() => h.view().counts.complete);
  assert.deepEqual(h.pages, [0, 25, 0, 25, 50, 75, 100]);
  h.inventory.set('Mnew', { emailId: 'Mnew', conversationId: 'Tnew', subject: 'After start' });
  h.inFolder.add('Mnew');
  h.inFolder.delete('M116');
  h.inFolder.delete('M110');
  assert.equal(h.deck.owns(scope.accountId, 'T110', 'M110'), true, 'Review owns waiting conversations');
  const expected = [...new Set(rows.map(row => row.conversationId))].filter(id => !['T110', 'T116'].includes(id));
  for (const id of expected) {
    await h.ready();
    const session = h.view();
    assert.equal(session.current, id);
    if (id === 'T1') {
      const reviewed = session.conversations.find(row => row.conversationId === id);
      assert.equal(reviewed.mail.message.id, 'M51');
      assert.deepEqual(reviewed.card.otherMessages, [
        { id: 'M1', subject: supplier, receivedAt: date },
        { id: 'M26', subject: 'Message 26', receivedAt: date },
      ]);
      assert.deepEqual(deckRpc.deckRead.output.parse(h.deck.view()).session.conversations
        .find(row => row.conversationId === id).card.otherMessages, reviewed.card.otherMessages);
    }
    assert.ok(session.conversations.filter(row => ['screening', 'preparing', 'ready'].includes(row.status)).length <= 6);
    const request = h.decision();
    const accepted = await h.deck.approve(request);
    assert.notEqual(accepted.view.session.current, id, 'the next card appears as soon as the decision is accepted');
    assert.equal((await h.deck.approve(request)).view.revision, h.deck.view().revision, 'a repeated request is accepted once');
    await assert.rejects(async () => h.deck.approve({ ...request, fingerprint: 'f'.repeat(64) }), /plan changed/);
    await h.tick();
  }
  await h.until(() => h.view().phase === 'clear');
  const { counts } = h.view();
  assert.deepEqual(counts, { total: 114, finished: 114, automatic: 0, moved: 2, complete: true });
  assert.equal(new Set(h.writes.flat()).size, 114);
  assert.deepEqual([...h.inFolder], ['Mnew']);
  assert.equal(h.store.read().session.discovery.skim.length, 0);
  assert.equal(h.deck.owns(scope.accountId, 'Tnew', 'Mnew', [scope.mailboxId]), false);
  // Opening Review again checks the same mailbox for new mail.
  h.pages.length = 0;
  await h.deck.start(scope);
  await h.ready();
  assert.equal(h.view().current, 'Tnew');
  assert.deepEqual(h.view().counts, { total: 1, finished: 0, automatic: 0, moved: 0, complete: true });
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
  await h.until(() => h.view().activity.includes('screening'));
  assert.equal(h.threads.size, 0);
  await h.restart();
  await h.until(() => h.threads.has('T1') && h.view().cleanup.archived === 1);
  const [archive] = h.view().cleanup.archives;
  assert.deepEqual(archive, { emailId: 'M2', subject: 'Confirmed archive', ruleTitle: 'Synthetic rule',
    archiveResultKey: archive.archiveResultKey });
  assert.match(archive.archiveResultKey, /^[a-f0-9]{64}$/);
  const automatic = h.view().conversations.find(row => row.conversationId === 'T2');
  assert.equal(automatic.status, 'done');
  assert.equal(automatic.result.automatic, 'Synthetic rule');
  assert.equal(automatic.lane, null);
  assert.equal(h.threads.has('T2'), false);
  await h.ready();
  assert.equal(h.view().current, 'T1');
  assert.equal(h.store.read().session.conversations[0].screened, 3);
  await h.restart();
  assert.equal(h.view().cleanup.archives.length, 1);
  assert.equal(h.view().current, 'T1');
  await h.until(() => h.view().counts.complete);
  assert.equal(h.view().counts.automatic, 1);
  const result = await h.deck.archiveResult({ sessionId: h.view().id, emailId: archive.emailId, resultKey: archive.archiveResultKey });
  assert.equal(result.outcome, 'archived');
  assert.equal(result.view.session.cleanup.archives[0].resultArchived, true);
  assert.ok(!h.deck.owns(scope.accountId, 'Tunknown', 'Munknown', [scope.mailboxId]));
  await h.deck.dispose();
});

test('an eligible card opens while a later page and screening are held', async () => {
  const page = Promise.withResolvers();
  const wave = Promise.withResolvers();
  const screens = [];
  const [initial, kept, held] = [...new Set(rows.map(row => row.conversationId))];
  const h = harness({
    load: async () => ({ rules: [{ action: 'archive' }] }),
    async screen(target, _rules, signal, _offset, report) {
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
    await h.deck.start(scope);
    await h.until(() => screens.includes(held) && h.threads.has(kept));
    await h.prepare();
    assert.equal(h.view().current, kept);
    assert.equal(h.view().counts.complete, false);
    assert.equal(h.view().cleanup.archived, rows.filter(row => row.conversationId === initial).length);
    assert.deepEqual(h.pages, [0, 25]);
    assert.ok(!h.threads.has(initial));
    const request = h.decision();
    await h.restart();
    h.controls.queryChange = true; // automatic archives invalidated the held query cursor
    wave.resolve();
    page.resolve();
    await h.until(() => h.threads.has(held) && h.view().counts.complete);
    assert.match(h.view().cleanup.issue, /could not be checked/);
    assert.equal(screens.filter(id => id === initial).length, 1);
    assert.equal(h.decision().fingerprint, request.fingerprint);
    await h.deck.approve(request);
    await h.until(() => h.writes.length === 1);
    await h.ready();
    assert.equal(h.view().current, held);
  } finally {
    page.resolve();
    wave.resolve();
    await h.deck.dispose();
  }
});

test('changing the mailbox during a running write lets it settle, then starts the new review', async () => {
  const h = harness(undefined, { plain: true });
  const hold = Promise.withResolvers();
  h.controls.holdWrites = hold.promise;
  h.controls.executing = Promise.withResolvers();
  await h.deck.start(scope);
  await h.ready();
  const first = h.view().id;
  await h.deck.approve(h.decision());
  await h.tick();
  await h.until(() => h.view().conversations.find(row => row.conversationId === "T1").work === "archive");
  const switching = (await h.deck.start(inbox)).session;
  assert.equal(switching.phase, 'switching');
  assert.equal(switching.id, first);
  assert.deepEqual(switching.activity, ['switching', 'applying']);
  assert.equal(h.deck.owns(scope.accountId, 'T1', 'M1'), true, 'the running write keeps its conversation');
  assert.equal(h.deck.owns(scope.accountId, 'T3', 'M3'), false, 'waiting conversations are released');
  await h.tick();
  assert.equal(h.view().id, first);
  hold.resolve();
  await h.until(() => h.view().id !== first);
  assert.equal(h.writes.length, 3, 'the running conversation archived each message once');
  assert.deepEqual(h.view().mailbox, inbox);
  assert.equal(h.view().folder, 'Inbox');
  await h.until(() => h.view().phase === 'clear');
  await h.deck.dispose();
});

test('archiving the parent or an email thread never stops the review; Review reopens what it needs', async () => {
  const h = harness(undefined, { plain: true });
  await h.deck.start(scope);
  await h.until(() => h.threads.size === 6);
  assert.ok([...h.threads.values()].every(thread => thread.parent === 'review-parent'));
  assert.equal(h.parents.length, 1, 'concurrent launches create the parent once');
  // BB archives the parent and cascades to its email threads.
  h.archived.add('review-parent');
  for (const id of h.threads.keys()) h.archived.add(id);
  h.threads.get('T3').busy = false;
  await h.prepare();
  await h.until(() => h.reopened.includes('T3'));
  assert.equal(h.view().phase, 'active');
  assert.match(h.threads.get('T3').prompt, /preparing one Inbox Zero email review/);
  await h.ready();
  await h.deck.approve(h.decision());
  await h.until(() => h.threads.has('T7') && h.writes.length === 3);
  assert.ok(h.reopened.includes('review-parent'));
  await h.deck.dispose();
});

test('Skip moves the current card to the end and retired sessions are treated as finished', async () => {
  const h = harness(undefined, { plain: true });
  await h.deck.start(scope);
  await h.until(() => h.view().counts.complete);
  await h.ready();
  const { id } = h.view();
  await h.deck.skip({ sessionId: id, conversationId: 'T1' });
  assert.equal(h.view().conversations.at(-1).conversationId, 'T1');
  await h.ready();
  assert.equal(h.view().current, 'T2');
  await assert.rejects(async () => h.deck.skip({ sessionId: id, conversationId: 'Tmissing' }), /no longer waiting/);
  await h.deck.dispose();
  const legacy = harness();
  legacy.store.save({ revision: 9, session: { id: randomUUID(), phase: 'active', conversations: [{ conversationId: 'T1', status: 'applying', apply: { selected: [], started: true } }] } });
  assert.equal(legacy.deck.view().session, null);
  await legacy.deck.start(scope);
  assert.equal(legacy.view().phase, 'active');
  await legacy.deck.dispose();
});
