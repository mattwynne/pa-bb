import { syntheticTopic } from './synthetic-topic.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck, planProgress } from '../deck.ts';
import { checklist, deckRpc, keyedProgress, planReady } from '../deck-contract.ts';
import { reviewCheck, reviewDiagnostics } from '../review-diagnostics.ts';

export const mailbox = { accountId: 'synthetic', mailboxId: 'screener' };
export const venue = [
  'Create “Spring workshop venue” in the Events Area.',
  'Add “Call [[People/Alex Example]] about the deposit, then finish and send the reply” to Spring workshop venue.',
  'Save a reply draft to dana@example.com confirming 14 March, for the action in step 2.',
];
const emailId = 'Mvenue';
const conversationId = 'Tvenue';
const threadId = 'thread-venue';
const subject = 'Spring workshop venue';
const row = { emailId, conversationId, subject };
export const venueRow = row;
const mail = { message: { id: emailId, subject, receivedAt: '2026-03-01T17:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/Tvenue.Mvenue?u=12345678' } };

export function planFixture({ history, initial, title = subject, rows = [{ ...row, subject: title }], learningScope, learningEpoch, otherPlans, finishedAt } = {}) {
  let state = initial ?? { revision: 0, session: null };
  const logs = [];
  const sends = [];
  const writes = [];
  const reads = [];
  const threadArchives = [];
  const reopens = [];
  const host = { busy: true, pending: [], interaction: false };
  const control = {
    todos: [], checklistIssue: null, summaryIssue: null, member: true, identity: 'a'.repeat(64),
    archive: 'confirmed', spawn: true, binding: true, spawns: 0,
    // BB Thread archive outcome: 'archived', 'busy', 'dependent', 'unconfirmed', or a function returning one.
    threadArchive: 'archived', reopen: true,
    // Conversation update evidence, or null if the conversation is unchanged.
    newMail: null,
    // Reviewed emails no longer in the folder, and other conversation mail now in it.
    gone: new Set(), stray: [],
  };
  const inFolder = emailId => control.stray.some(item => item.emailId === emailId) || control.member && !control.gone.has(emailId);
  const store = { read: () => structuredClone(state), save(next) {
    history?.record(state.session, next.session);
    state = JSON.parse(JSON.stringify(next));
  } };
  const ports = {
    folder: async () => ({ folder: 'Screener', projectId: 'personal' }),
    page: async () => ({ status: 'page', state: 'fixed', total: rows.length, rows }),
    conversation: async (_folder, _before, id) => ({ rows: [...rows.filter(item => inFolder(item.emailId)), ...control.stray].filter(item => item.conversationId === id) }),
    membership: async (_mailbox, emailIds) => emailIds.map(id =>
      ({ ...[...rows, ...control.stray].find(item => item.emailId === id), inFolder: inFolder(id) })),
    find: async () => control.spawn ? threadId : undefined,
    parent: async () => 'review-parent',
    spawn: async () => { control.spawn = true; control.spawns++; return threadId; },
    reopen: async id => {
      reopens.push(id);
      if (!control.reopen) return false;
      delete host.archived;
      return true;
    },
    archive: async id => {
      threadArchives.push(id);
      const outcome = typeof control.threadArchive === 'function' ? await control.threadArchive() : control.threadArchive;
      if (outcome === 'archived') host.archived = true;
      return outcome;
    },
    matches: async id => control.spawn && control.binding && id === threadId,
    // BB reports a Thread as exactly idle only when it is not busy.
    state: async () => ({ ...host, idle: !host.busy }),
    send: async (id, prompt) => { assert.equal(id, threadId); sends.push(prompt); host.busy = true; },
    checklist: id => reviewCheck('plan_read', async () => {
      reads.push(['checklist_get', id]);
      if (control.checklistIssue === 'unavailable') throw new Error('SYNTHETIC_SECRET', { cause: 'PRIVATE_BODY' });
      return checklist.parse({ pinned: control.pinned ?? true, todos: control.checklistIssue ?? control.todos });
    }),
    progress: keys => reviewCheck('plan_read', async () => {
      reads.push(['checklist_progress', keys]);
      return keyedProgress.parse(control.summaryIssue ?? Object.fromEntries(keys.map(key => [key, planProgress(control.todos)])));
    }),
    diagnose: reviewDiagnostics(value => logs.push(value)),
    learningScope, learningEpoch,
    review: {
      search: async () => ({ status: 'page', rows: [], next: null }),
      readRelated: async (_account, { emailId: id }) => ({ ...mail.message, id, text: 'Could you confirm 14 March?' }),
      readMail: async target => ({ sources: target.emailIds.map(emailId => ({ accountId: mailbox.accountId, mailboxIds: [mailbox.mailboxId], version: 'b'.repeat(64), emailId, identity: control.identity })),
        messages: target.emailIds.map(id => ({ ...mail.message, id })), memberIds: target.emailIds, mail }),
      archiveSource: async (_target, before, after) => before.sources[0].identity !== after.sources[0].identity ? { status: 'changed' } :
        control.newMail ? { status: 'new_mail', ...control.newMail } : { status: 'unchanged' },
      conversationUpdate: async () => {
        if (control.updateError) throw control.updateError;
        return control.newMail ?? {};
      },
      archive: async ({ emailId }) => {
        writes.push(emailId);
        const outcome = typeof control.archive === 'function' ? await control.archive() : control.archive;
        if (outcome === 'confirmed') control.gone.add(emailId);
        return outcome;
      },
    },
  };
  const accountPeers = otherPlans && (() => [{
    topics: { topics: [], memberships: {} },
    conversations: otherPlans().map(conversationId => ({ conversationId, status: 'ready', emailIds: [emailId] })),
  }]);
  let deck = decisionDeck(store, ports, { accountPeers, finishedAt });
  const view = () => {
    const value = deck.view();
    assert.deepEqual(value, JSON.parse(JSON.stringify(value)), 'BB RPC returns JSON');
    return deckRpc.deckRead.output.parse(value).session;
  };
  const email = () => view()?.conversations[0];
  const tick = async () => { await deck.wake(); await setImmediate(); };
  const until = async condition => {
    for (let i = 0; i < 30 && !condition(); i++) await tick();
    assert.ok(condition(), JSON.stringify({ status: email()?.status, logs }));
  };
  const prepare = async () => {
    await deck.start(mailbox);
    await until(() => email()?.threadId);
    assert.equal(email().status, 'preparing');
  };
  const steps = (contents, status = 'pending') => { control.todos = contents.map(content => ({ content, status })); };
  const ready = async (contents = venue, fields = {}) => {
    steps(contents);
    const saved = store.read().session.conversations[0];
    const preparation = saved.refresh?.status === 'sent' ? saved.refresh.id : saved.preparationId;
    if (saved.groupChecked !== preparation) {
      await deck.searchMail(threadId, view().id, conversationId, { filter: { subject: title } });
      const cited = (saved.refresh?.emailIds ?? saved.emailIds)[0];
      await deck.reviewOriginal(threadId, view().id, conversationId, cited);
      await deck.selectGroup(threadId, view().id, conversationId, { conversationIds: [], topic: syntheticTopic(title, [cited]) });
      for (const id of saved.refresh?.emailIds ?? saved.emailIds)
        await deck.reviewOriginal(threadId, view().id, conversationId, id);
    }
    await deck.ready(threadId, view().id, conversationId, planReady.parse({
      brief: 'Confirm 14 March for the spring workshop.', excerpt: 'Could you confirm 14 March?', ...fields,
    }));
    host.busy = false;
  };
  const decision = (archive = true) => ({
    sessionId: view().id, conversationId, requestId: randomUUID(), archive,
    fingerprint: email().card.plan.fingerprints.archive,
  });
  return {
    get deck() { return deck; }, prepare, ready, email, view, tick, until, steps, decision, threadId, conversationId,
    host, control, logs, reads, sends, writes, store, ports, threadArchives, reopens,
    async restart() { await deck.dispose(); deck = decisionDeck(store, ports, { accountPeers, finishedAt }); },
  };
}
