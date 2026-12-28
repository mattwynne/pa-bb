import { syntheticTopic } from './synthetic-topic.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck } from '../deck.ts';
import { deckRpc } from '../deck-contract.ts';

export const scope = { accountId: 'synthetic', mailboxId: 'screener' };
export const inbox = { accountId: 'synthetic', mailboxId: 'inbox' };
export const date = '2026-11-02T11:00:00Z';
export const supplier = 'Supplier order AC-724 shipping confirmation';
export const rows = Array.from({ length: 116 }, (_, i) => ({
  emailId: 'M' + (i + 1), conversationId: [0, 25, 50].includes(i) ? 'T1' : 'T' + (i + 1),
  subject: i === 0 || i === 113 ? supplier : i === 114 ? 'Supplier order AC-999 shipping confirmation' : 'Message ' + (i + 1),
}));

export function harness(cleanup, { plain = false, inventoryRows = rows, contextIds = [], history } = {}) {
  // Use the same JSON persistence boundary as the SQLite pipeline store.
  let saved = JSON.stringify({ revision: 0, session: null });
  const store = { read: () => JSON.parse(saved), save: next => {
    history?.record(store.read().session, next.session);
    saved = JSON.stringify(next);
  } };
  // Plain fixtures have no related supplier mail, so only the tested change affects freshness.
  const inventory = new Map(inventoryRows.map(row => [row.emailId, plain && /Supplier/.test(row.subject) && row.emailId !== 'M1'
    ? { ...row, subject: 'Message ' + row.emailId.slice(1) } : row]));
  const inFolder = new Set([...inventory.keys()].filter(id => !contextIds.includes(id)));
  const threads = new Map();
  const writes = [];
  const pages = [];
  const evidence = [];
  const reopened = [];
  const parents = [];
  const archived = new Set();
  const controls = { queryChange: false, newMail: new Map(), holdWrites: undefined, holdPage: undefined, executing: undefined };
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
    membership: async (_mailbox, emailIds) => metadata(emailIds),
    review: {
      search: async () => ({ status: 'page', next: null, rows: [...inventory.values()].map(row => ({
        ...row, inFolder: inFolder.has(row.emailId), roles: [], sender: 'supplier@example.test', receivedAt: date,
      })).slice(0, 25) }),
      readMail: async target => {
        const row = inventory.get(target.anchorId);
        return { messages: target.emailIds.map(id => ({
          id, subject: inventory.get(id).subject, receivedAt: date,
          url: 'https://app.fastmail.com/mail/Archive/' + target.conversationId + '.' + id,
        })), sources: target.emailIds.filter(id => inFolder.has(id)).map(emailId => ({ emailId, mailboxIds: [target.mailboxId] })), mail: {
          message: { id: row.emailId, subject: target.conversationId === 'T1' ? supplier : row.subject,
            url: 'https://app.fastmail.com/mail/Archive/' + target.conversationId + '.' + row.emailId,
            receivedAt: date, excerpt: 'Synthetic original message.' },
          total: target.emailIds.length, context: [], incomplete: false, sender: 'supplier@example.test',
        } };
      },
      readRelated: async (_account, candidate) => {
        evidence.push(candidate.emailId);
        return { id: candidate.emailId, subject: inventory.get(candidate.emailId).subject, receivedAt: date,
          url: 'https://app.fastmail.com/mail/Archive/' + candidate.conversationId + '.' + candidate.emailId,
          text: 'The supplier confirmed AC-724 shipped.' };
      },
      archiveSource: async (target, before, after) => controls.newMail.get(target.conversationId) ??
        ({ status: JSON.stringify(before) === JSON.stringify(after) ? 'unchanged' : 'changed' }),
      movedSource: async target => controls.newMail.get(target.conversationId) ?? { status: 'unchanged' },
      archive: async ({ emailId }, _mailbox, signal) => {
        controls.executing?.resolve();
        if (controls.holdWrites) await abortable(controls.holdWrites, signal);
        assert.ok(inFolder.delete(emailId), 'each target is archived once');
        writes.push(emailId);
        return 'confirmed';
      },
    },
    checklist: async id => ({ pinned: true, todos: controls.readChecklist ? await controls.readChecklist(id) : [] }),
    progress: async keys => Object.fromEntries(keys.map(key => [key, { done: 0, total: 0 }])),
    find: async (_project, _session, id) => threads.has(id) ? id : undefined,
    matches: async (thread, _session, id) => thread === id && threads.has(id),
    parent: async () => { parents.push('review-parent'); await setImmediate(); return 'review-parent'; },
    reopen: async thread => { reopened.push(thread); archived.delete(thread); return true; },
    archive: async id => { archived.add(id); return 'archived'; },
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
  const group = async (row, ids = []) => {
    const session = view();
    await deck.searchMail(row.threadId, session.id, row.conversationId, { filter: { text: 'fixture' } });
    for (const id of ids) {
      const candidate = [...inventory.values()].find(row => row.conversationId === id);
      await deck.reviewOriginal(row.threadId, session.id, row.conversationId, candidate.emailId);
    }
    const cited = store.read().session.conversations.find(item => item.conversationId === row.conversationId).emailIds[0];
    await deck.reviewOriginal(row.threadId, session.id, row.conversationId, cited);
    const selection = await deck.selectGroup(row.threadId, session.id, row.conversationId,
      { conversationIds: ids, topic: syntheticTopic(row.subject, [cited]) });
    for (const { emailIds } of selection.covered) {
      for (const emailId of emailIds) await deck.reviewOriginal(row.threadId, session.id, row.conversationId, emailId);
    }
    return selection;
  };
  const prepare = async (session = view()) => {
    for (const row of session.conversations.filter(row => row.status === 'preparing' && row.threadId)) {
      const thread = threads.get(row.threadId);
      if (!thread.busy || archived.has(row.threadId)) continue;
      const savedRow = store.read().session.conversations.find(item => item.conversationId === row.conversationId);
      if (savedRow.groupChecked !== savedRow.preparationId) await group(row);
      const recheck = savedRow.recheck?.status === 'working' ? { recheckKey: savedRow.recheck.key } : {};
      await deck.ready(row.threadId, session.id, row.conversationId, { brief: 'Synthetic plan.', ...recheck });
      thread.busy = false;
    }
    await tick();
  };
  const ready = async () => {
    let session = view();
    for (let i = 0; i < 10 && !session.current; i++) {
      await prepare(session);
      session = view();
    }
    return session;
  };
  const decision = (session = view()) => {
    const row = session.conversations.find(row => row.conversationId === session.current);
    return { sessionId: session.id, conversationId: row.conversationId, fingerprint: row.card.plan.fingerprints.archive, archive: row.card.archive, requestId: randomUUID() };
  };
  return { get deck() { return deck; }, ports, store, view, tick, until, prepare, group, ready, decision, threads, controls, evidence,
    writes, pages, inFolder, inventory, reopened, archived, parents,
    async restart() { await deck.dispose(); deck = decisionDeck(store, ports); },
  };
}
