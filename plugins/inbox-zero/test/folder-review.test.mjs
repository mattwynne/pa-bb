import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { historyMigration, reviewHistory } from '../review-history.ts';
import { deckRpc } from '../deck-contract.ts';
import { date, harness, rows, scope, supplier } from './folder-fixture.mjs';

test('only complete inventories update the folder reading, even between trend samples', async t => {
  const h = harness(undefined, { inventoryRows: rows.slice(0, 26) });
  t.after(() => h.deck.dispose());
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const page = h.ports.page;
  let fail = true;
  h.ports.page = (...args) => {
    if (fail && args[2]) throw new Error('Synthetic failure');
    return page(...args);
  };
  assert.equal((await h.deck.start(scope)).session.folderCount, null);
  await h.until(() => h.view().discovery === 'retrying');
  assert.equal(h.view().folderCount, null);
  fail = false;
  t.mock.timers.tick(3100);
  await h.until(() => h.view().discovery === 'verified');
  assert.deepEqual(h.view().folderCount, { at: start, total: 26 });
  const saved = h.store.read();
  saved.session.nextDiscoveryAt = 1;
  h.store.save(saved);
  fail = true;
  await h.until(() => h.view().discovery === 'retrying');
  assert.deepEqual(h.view().folderCount, { at: start, total: 26 });
  h.inFolder.clear();
  h.controls.queryChange = true;
  fail = false;
  t.mock.timers.tick(3100);
  await h.until(() => h.view().discovery === 'verified');
  assert.deepEqual(h.view().folderCount, { at: start + 3100, total: 0 });
  assert.deepEqual(h.view().observations, [{ at: start, total: 26 }]);
  assert.deepEqual(h.writes, []);
});

test('oldest-first discovery accounts for every starting conversation and later arrivals', async t => {
  const h = harness(undefined, { plain: true });
  t.after(() => h.deck.dispose());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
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
      assert.deepEqual(reviewed.originals[0].messages.filter(message => message.id !== 'M51'), [
        { id: 'M1', subject: supplier, receivedAt: date, url: 'https://app.fastmail.com/mail/Archive/T1.M1' },
        { id: 'M26', subject: 'Message 26', receivedAt: date, url: 'https://app.fastmail.com/mail/Archive/T1.M26' },
      ]);
      assert.deepEqual(deckRpc.deckRead.output.parse(h.deck.view()).session.conversations
        .find(row => row.conversationId === id).originals[0].messages.filter(message => message.id !== 'M51'), reviewed.originals[0].messages.filter(message => message.id !== 'M51'));
    }
    assert.ok(session.conversations.filter(row => ['screening', 'preparing', 'ready'].includes(row.status)).length <= 6);
    const request = h.decision();
    const accepted = await h.deck.approve(request);
    assert.notEqual(accepted.view.session.current, id, 'the next card appears as soon as the decision is accepted');
    assert.equal((await h.deck.approve(request)).view.revision, h.deck.view().revision, 'a repeated request is accepted once');
    await assert.rejects(async () => h.deck.approve({ ...request, fingerprint: 'f'.repeat(64) }), /plan changed/);
    await h.tick();
  }
  await h.until(() => h.view().counts.finished === 114);
  const { counts } = h.view();
  assert.deepEqual(counts, { total: 114, finished: 114, automatic: 0, moved: 2, complete: true });
  assert.equal(new Set(h.writes.flat()).size, 114);
  assert.deepEqual([...h.inFolder], ['Mnew']);
  assert.equal(h.deck.owns(scope.accountId, 'Tnew', 'Mnew', [scope.mailboxId]), false);
  // A scheduled scan discovers the arrival in the same configured Mailbox.
  const saved = h.store.read();
  saved.session.nextDiscoveryAt = 1;
  h.store.save(saved);
  await h.until(() => h.view().conversations.some(row => row.conversationId === 'Tnew'));
  await h.ready();
  assert.equal(h.view().current, 'Tnew');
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
  assert.deepEqual(archive, { emailId: 'M2', subject: 'Confirmed archive', ruleTitle: 'Synthetic rule' });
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
  // The standing-rule result is in Done without any owner action, once, across restarts.
  const { entries } = h.deck.done({ sessionId: h.view().id });
  assert.deepEqual(entries.map(({ kind, outcome, emails }) => ({ kind, outcome, emails })),
    [{ kind: 'rule', outcome: 'Archived by Synthetic rule.', emails: [{ id: 'M2', subject: 'Confirmed archive' }] }]);
  assert.equal(h.view().doneCount, 1);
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

test('archiving the parent or an email thread never stops the review; Review reopens what it needs', async () => {
  const h = harness(undefined, { plain: true });
  await h.deck.start(scope);
  for (let i = 0; i < 5; i++) {
    await h.until(() => h.threads.size > i);
    await h.group(h.view().conversations.filter(row => row.threadId)[i]);
  }
  await h.until(() => h.threads.size === 6);
  assert.ok([...h.threads.values()].every(thread => thread.parent === 'review-parent'));
  assert.equal(h.parents.length, 1, 'concurrent launches create the parent once');
  // BB archives the parent and cascades to its email threads.
  h.archived.add('review-parent');
  for (const id of h.threads.keys()) h.archived.add(id);
  h.threads.get('T3').busy = false;
  await h.prepare();
  await h.until(() => h.reopened.includes('T3'));
  assert.deepEqual(h.view().mailbox, scope);
  assert.match(h.threads.get('T3').prompt, /preparing one Inbox Zero Plan/);
  await h.ready();
  await h.deck.approve(h.decision());
  await h.until(() => h.threads.has('T7') && h.writes.length === 3);
  assert.ok(h.reopened.includes('review-parent'));
  await h.deck.dispose();
});

test('Skip moves the current Plan to the end', async () => {
  const h = harness(undefined, { plain: true });
  await h.deck.start(scope);
  await h.until(() => h.view().counts.complete);
  await h.ready();
  const { id } = h.view();
  await h.until(() => h.view().conversations.some(row => row.conversationId === 'T2' && row.threadId));
  await h.prepare();
  await h.deck.skip({ sessionId: id, conversationId: 'T1' });
  assert.equal(h.view().conversations.at(-1).conversationId, 'T1');
  await h.ready();
  assert.equal(h.view().current, 'T2');
  await assert.rejects(async () => h.deck.skip({ sessionId: id, conversationId: 'Tmissing' }), /no longer waiting/);
  await h.deck.dispose();

});

test('the earliest review claims a duplicate and a follow-up before another thread starts', async t => {
  const inventoryRows = [
    { emailId: 'Mlead', conversationId: 'Tlead', subject: 'Workshop booking' },
    { emailId: 'Mrelay', conversationId: 'Trelay', subject: 'Workshop booking' },
    { emailId: 'Mfollow', conversationId: 'Tfollow', subject: 'Capacity confirmed' },
    { emailId: 'Mother', conversationId: 'Tother', subject: 'Unrelated report' },
    { emailId: 'Marchive', conversationId: 'Tarchive', subject: 'Prior venue booking' },
    { emailId: 'Msent', conversationId: 'Tsent', subject: 'Sent workshop reply' },
  ];
  const h = harness(undefined, { inventoryRows, contextIds: ['Marchive', 'Msent'] });
  t.after(() => h.deck.dispose());
  await h.deck.start(scope);
  await h.until(() => h.threads.has('Tlead') && h.view().conversations.filter(row => row.status === 'preparing').length === 4);
  assert.deepEqual([...h.threads.keys()], ['Tlead']);
  const { id } = h.view();
  const hits = await h.deck.searchMail('Tlead', id, 'Tlead', { filter: { text: 'workshop' } });
  assert.deepEqual(hits.rows.filter(row => !row.inFolder).map(row => row.emailId), ['Marchive', 'Msent']);
  for (const emailId of ['Marchive', 'Msent']) await h.deck.reviewOriginal('Tlead', id, 'Tlead', emailId);
  const lead = h.view().conversations.find(row => row.conversationId === 'Tlead');
  const { covered, unavailable } = await h.group(lead, ['Trelay', 'Tfollow', 'Tarchive', 'Tsent']);
  assert.deepEqual({ covered, unavailable }, {
    covered: [
      { conversationId: 'Tlead', emailIds: ['Mlead'] },
      { conversationId: 'Trelay', emailIds: ['Mrelay'] },
      { conversationId: 'Tfollow', emailIds: ['Mfollow'] },
    ],
    unavailable: ['Tarchive', 'Tsent'],
  });
  await h.deck.ready('Tlead', id, 'Tlead', { brief: 'Confirm the booking and the updated capacity.' });
  h.threads.get('Tlead').busy = false;
  await h.until(() => h.threads.has('Tother'));
  assert.deepEqual([...h.threads.keys()], ['Tlead', 'Tother']);
  const card = h.view().conversations.find(row => row.conversationId === 'Tlead');
  assert.deepEqual(card.originals.slice(1).flatMap(group => group.messages.map(message => message.url)), [
    'https://app.fastmail.com/mail/Archive/Trelay.Mrelay', 'https://app.fastmail.com/mail/Archive/Tfollow.Mfollow',
  ]);
  await h.deck.approve(h.decision());
  await h.until(() => h.writes.length === 3);
  assert.deepEqual(h.writes, ['Mlead', 'Mrelay', 'Mfollow']);
  assert.deepEqual([...h.inFolder], ['Mother']);
});

const pair = [
  { emailId: 'Mfirst', conversationId: 'Tfirst', subject: 'Workshop booking' },
  { emailId: 'Msecond', conversationId: 'Tsecond', subject: 'Re: Workshop booking' },
];

test('an Approval waiting for Checklist cannot accept a Plan moved to Later', async t => {
  const h = harness(undefined, { inventoryRows: pair });
  t.after(() => h.deck.dispose());
  await h.deck.start(scope);
  await h.ready();
  const request = h.decision();
  const row = h.view().conversations.find(item => item.conversationId === request.conversationId);
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  h.controls.readChecklist = async id => {
    if (id === row.threadId) { reading.resolve(); await resume.promise; }
    return [];
  };
  const inflight = assert.rejects(h.deck.approve(request, row.threadId), /The plan changed/);
  try {
    await reading.promise;
    h.deck.later({ sessionId: h.view().id, conversationId: row.conversationId, revision: row.revision });
  } finally { resume.resolve(); }
  await inflight;
  assert.deepEqual(h.writes, []);
  assert.equal(h.view().conversations.find(item => item.conversationId === row.conversationId).later, true);
});

test('owner can split and add a conversation in chat and must approve the new coverage', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec(historyMigration);
  const history = reviewHistory(db);
  const h = harness(undefined, { inventoryRows: pair, history });
  t.after(async () => { await h.deck.dispose(); db.close(); });
  await h.deck.start(scope);
  await h.until(() => h.threads.has('Tfirst'));
  const base = h.view().conversations[0];
  await h.group(base, ['Tsecond']);
  await h.prepare();
  const original = h.decision();
  const split = await h.deck.regroupReview('Tfirst', h.view().id, 'Tfirst', {
    action: 'split', conversationId: 'Tsecond', revision: h.view().conversations[0].revision,
  });
  assert.deepEqual(split.covered, [{ conversationId: 'Tfirst', emailIds: ['Mfirst'] }]);
  await assert.rejects(h.deck.approve(original, 'Tfirst'), /The plan changed/);
  await h.until(() => h.threads.has('Tsecond') && h.threads.get('Tfirst').busy);
  await h.prepare();
  const separate = h.decision();
  assert.notEqual(separate.fingerprint, original.fingerprint);
  const result = await h.deck.regroupReview('Tfirst', h.view().id, 'Tfirst', {
    action: 'add', conversationId: 'Tsecond', revision: h.view().conversations[0].revision,
  });
  assert.deepEqual(result.covered.map(row => row.conversationId), ['Tfirst', 'Tsecond']);
  await assert.rejects(h.deck.approve(separate), /The plan changed/);
  await h.until(() => h.threads.get('Tfirst').busy);
  await h.prepare();
  assert.notEqual(h.decision().fingerprint, original.fingerprint);
  assert.deepEqual(h.view().conversations.map(row => row.conversationId), ['Tfirst']);
  const events = history.read({ sessionId: h.view().id, limit: 100 }).events;
  const membership = events.filter(event => event.event === 'review_regrouped' && event.conversationId === 'Tfirst');
  assert.deepEqual(membership.map(event => event.covered.map(row => row.conversationId)), [
    ['Tfirst', 'Tsecond'], ['Tfirst'], ['Tfirst', 'Tsecond'],
  ]);
});
