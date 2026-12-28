import { seed009 } from './pipeline-seed.mjs';
import { syntheticTopic } from './synthetic-topic.mjs';
// A synthetic Fastmail account at the Inbox Zero RPC boundary, an in-process Review board on top of it, and the
// registered plugin for agent tools. Every message, address and identifier here is synthetic.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck, planProgress } from '../deck.ts';
import { deckRpc, planReady } from '../deck-contract.ts';
import { registerDeck } from '../deck-registration.ts';
import { reviewDiagnostics } from '../review-diagnostics.ts';
import { reviewMail } from '../review-mail.ts';

export const accountId = 'synthetic';
export const scope = { accountId, mailboxId: 'screener' };
/** Private-looking text that must never reach a log. */
export const sentinel = 'SYNTHETIC_PRIVATE_VENUE_BODY';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sorted = values => [...values].sort();

export function mailWorld() {
  const emails = new Map();
  const writes = [];
  const failures = { always: false, next: new Map() };
  let clock = Date.parse('2026-03-01T17:00:00Z');
  const members = threadId => sorted([...emails.values()].filter(email => email.threadId === threadId).map(email => email.id));
  const exact = id => {
    const email = emails.get(id);
    if (!email) throw new Error('Unknown synthetic email');
    return email;
  };
  const identity = email => digest([email.id, email.blobId, email.threadId]);
  const version = threadId => digest(members(threadId).map(id => [id, exact(id).blobId, threadId]));
  const message = email => ({ id: email.id, subject: email.subject, receivedAt: email.receivedAt,
    url: `https://app.fastmail.com/mail/Screener/${email.threadId}.${email.id}?u=00000000` });
  const observed = email => ({ accountId, emailId: email.id, identity: identity(email), mailboxIds: sorted(email.mailboxes) });
  const inFolder = (mailboxId, email) => email.mailboxes.has(mailboxId);
  const row = email => ({ emailId: email.id, conversationId: email.threadId, subject: email.subject });

  const methods = {
    inboxZeroFolders: () => ({ accountId, folders: [
      { id: 'screener', path: 'Screener', inbox: false }, { id: 'events', path: 'Events', inbox: false }] }),
    inboxZeroReviewPage: ({ mailboxId, cursor }) => {
      const rows = [...emails.values()].filter(email => inFolder(mailboxId, email)).map(row);
      const offset = cursor?.offset ?? 0;
      return { status: 'page', state: 'synthetic', total: rows.length, rows: rows.slice(offset, offset + 25) };
    },
    inboxZeroReviewConversation: ({ mailboxId, conversationId }) => ({ rows: [...emails.values()]
      .filter(email => email.threadId === conversationId && inFolder(mailboxId, email)).map(row) }),
    inboxZeroReviewMetadata: ({ mailboxId, emailIds }) => ({ rows: emailIds.filter(id => emails.has(id)).map(id => {
      const email = exact(id);
      return { emailId: id, conversationId: email.threadId, inFolder: inFolder(mailboxId, email) };
    }) }),
    inboxZeroOriginal: ({ emailId }) => {
      const email = exact(emailId);
      return { ...observed(email), version: identity(email), original: message(email), sender: email.from.email };
    },
    readMailConversation: ({ emailId }) => {
      const email = exact(emailId);
      return { ...observed(email), version: version(email.threadId), conversationId: email.threadId, memberIds: members(email.threadId) };
    },
    previewArchive: ({ emailId }) => {
      const email = exact(emailId);
      return { ...observed(email), conversationId: email.threadId };
    },
    inboxZeroEvidence: ({ emailId }) => {
      const email = exact(emailId);
      const ids = members(email.threadId);
      return { ...observed(email), version: version(email.threadId), sender: email.from.email,
        messages: ids.map(id => ({ ...message(exact(id)), text: exact(id).text })), coverage: { total: ids.length, incomplete: false } };
    },
    readMailEvidence: input => methods.inboxZeroEvidence(input),
    inboxZeroOwnMessages: ({ emailIds }) => {
      const rows = emailIds.map(exact);
      return { own: rows.filter(email => email.own).map(email => email.id),
        others: rows.filter(email => !email.own).map(email => ({ id: email.id, incoming: true,
          sender: { email: email.from.email, name: email.from.name } })),
        sentReplies: rows.filter(email => email.own).map(email => ({ id: email.id, sentAt: email.receivedAt })) };
    },
    searchReviewMail: ({ mailboxId }) => ({ status: 'page', next: null, rows: [...emails.values()].slice(0, 25).map(email => ({
      ...row(email), receivedAt: email.receivedAt, inFolder: inFolder(mailboxId, email), sender: email.from.email, roles: [],
    })) }),
    archive: ({ emailId, removeMailboxIds }) => {
      const email = exact(emailId);
      writes.push(emailId);
      for (const id of removeMailboxIds) email.mailboxes.delete(id);
      if (!email.mailboxes.size) email.mailboxes.add('archive');
      return 'confirmed';
    },
  };

  return {
    emails, writes, failures,
    add({ id, thread, subject, from, mailboxes = ['screener'], own = false }) {
      clock += 60_000;
      emails.set(id, { id, threadId: thread, blobId: 'B' + id, subject, from, own, mailboxes: new Set(mailboxes),
        receivedAt: new Date(clock).toISOString(), keywords: {}, text: `${sentinel} ${subject}` });
    },
    move(id, from, to) {
      const { mailboxes } = exact(id);
      assert.ok(mailboxes.delete(from));
      mailboxes.add(to);
    },
    label(id, mailbox) { exact(id).mailboxes.add(mailbox); },
    markRead(id) { exact(id).keywords.$seen = true; },
    /** Fastmail fails every call, or only the next call to one method. */
    unreachable(method) {
      if (method) failures.next.set(method, (failures.next.get(method) ?? 0) + 1);
      else failures.always = true;
    },
    async call(method, input) {
      await setImmediate();
      const pending = failures.next.get(method) ?? 0;
      if (failures.always || pending) {
        if (pending) failures.next.set(method, pending - 1);
        throw new Error(`${sentinel} Fastmail is unreachable`, { cause: sentinel });
      }
      const handler = methods[method];
      if (!handler) throw new Error('Unexpected synthetic Fastmail method ' + method);
      return structuredClone(handler(input));
    },
  };
}

export const people = {
  dana: { email: 'dana@example.test', name: 'Dana Example' },
  caterer: { email: 'orders@caterer.example.test', name: 'Caterer Example' },
  owner: { email: 'owner@example.test', name: 'Owner Example' },
};
export const defaultSteps = ['Add “Confirm 14 March with the venue” to Spring workshop venue.'];

/** The Review board for the Screener Mailbox, driven by ticks, with the BB threads and their agents simulated. */
export function topicFixture(world = mailWorld()) {
  let saved = { revision: 0, session: null };
  const store = { read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } };
  const threads = new Map();
  const logs = [];
  const mail = async (method, input, schema) => schema.parse(await world.call(method, input));
  const threadOf = conversationId => 'thread-' + conversationId;
  const ports = {
    folder: async () => ({ folder: 'Screener', projectId: 'personal', inbox: false }),
    page: (mailbox, _before, cursor) => world.call('inboxZeroReviewPage', { ...mailbox, ...(cursor ? { cursor } : {}) }),
    conversation: (mailbox, _before, conversationId) => world.call('inboxZeroReviewConversation', { ...mailbox, conversationId }),
    membership: async (mailbox, emailIds) => (await world.call('inboxZeroReviewMetadata', { ...mailbox, emailIds })).rows,
    find: async (_project, _session, conversationId) => threads.has(threadOf(conversationId)) ? threadOf(conversationId) : undefined,
    parent: async () => 'review-parent',
    spawn: async (_project, _session, conversationId, prompt) => {
      threads.set(threadOf(conversationId), { prompts: [prompt], busy: true, todos: [] });
      return threadOf(conversationId);
    },
    reopen: async () => true,
    archive: async () => 'archived',
    matches: async (threadId, _session, conversationId) => threadId === threadOf(conversationId) && threads.has(threadId),
    state: async threadId => ({ busy: threads.get(threadId)?.busy ?? false, pending: [] }),
    send: async (threadId, prompt) => {
      const thread = threads.get(threadId);
      thread.prompts.push(prompt);
      thread.busy = true;
    },
    checklist: async threadId => ({ pinned: true, todos: structuredClone(threads.get(threadId)?.todos ?? []) }),
    progress: async keys => Object.fromEntries(keys.map(key => [key, planProgress(threads.get(key)?.todos ?? [])])),
    diagnose: reviewDiagnostics(message => logs.push(message)),
    review: reviewMail(mail),
  };
  const deck = decisionDeck(store, ports, { discoveryInterval: 0 });
  const view = () => {
    const value = deck.view();
    assert.deepEqual(value, JSON.parse(JSON.stringify(value)), 'BB RPC returns JSON');
    return deckRpc.deckRead.output.parse(value).session;
  };
  const row = conversationId => view()?.conversations.find(item => item.conversationId === conversationId);
  const saved_ = conversationId => store.read().session?.conversations.find(item => item.conversationId === conversationId);
  const tick = async () => { await deck.wake(); await setImmediate(); };
  const until = async (condition, what = 'the expected board state') => {
    for (let i = 0; i < 60 && !condition(); i++) await tick();
    assert.ok(condition(), `${what} was not reached: ${JSON.stringify(view()?.conversations.map(item =>
      [item.conversationId, item.status, item.lane, item.notice, item.attention?.reason]))} ${logs.join(' | ')}`);
  };
  /** Wait for Review to ask the conversation's agent for a plan. */
  const asked = conversationId => {
    const item = saved_(conversationId);
    return item?.status === 'preparing' && item.prep === 'sent' && threads.get(item.threadId)?.busy;
  };
  /** The conversation's agent searches, chooses the group, reads every covered message and marks its plan ready. */
  async function prepare(conversationId, { steps = defaultSteps, join = [], topic } = {}) {
    await until(() => asked(conversationId), `a preparation request for ${conversationId}`);
    const sessionId = view().id;
    const threadId = saved_(conversationId).threadId;
    await deck.searchMail(threadId, sessionId, conversationId, { filter: { text: 'workshop' } });
    for (const other of join) {
      const first = [...world.emails.values()].find(email => email.threadId === other);
      await deck.reviewOriginal(threadId, sessionId, conversationId, first.id);
    }
    const claim = topic ?? syntheticTopic(saved_(conversationId).subject, [saved_(conversationId).emailIds[0]]);
    for (const emailId of claim.evidenceIds) await deck.reviewOriginal(threadId, sessionId, conversationId, emailId);
    const { covered } = await deck.selectGroup(threadId, sessionId, conversationId, { conversationIds: join, topic: claim });
    for (const { emailIds } of covered) for (const id of emailIds) await deck.reviewOriginal(threadId, sessionId, conversationId, id);
    threads.get(threadId).todos = steps.map(content => ({ content, status: 'pending' }));
    await deck.ready(threadId, sessionId, conversationId, planReady.parse({ brief: 'Dana asked to confirm 14 March for the spring workshop.' }));
    threads.get(threadId).busy = false;
    await until(() => row(conversationId)?.status === 'ready' && row(conversationId).lane === 'now', `${conversationId} Ready to review`);
  }
  async function receive(email) {
    world.add(email);
    await prepare(email.thread);
  }
  const decision = conversationId => ({ sessionId: view().id, conversationId, requestId: crypto.randomUUID(), archive: true,
    fingerprint: row(conversationId).card.plan.fingerprints.archive });
  return { world, deck, store, threads, logs, view, row, saved: saved_, tick, until, prepare, receive, decision, threadOf,
    async start() { await deck.start(scope); } };
}

/** The registered Inbox Zero plugin on a fake BB host, sharing the board saved by a fixture and its synthetic Fastmail. */
export async function registeredPlugin(fixture) {
  const db = new DatabaseSync(':memory:');
  seed009(db, fixture.store.read());
  const sessionId = fixture.view().id;
  const tools = new Map();
  const warnings = [];
  let rpc, dispose;
  const thread = threadId => {
    const known = fixture.threads.get(threadId);
    if (!known) throw Object.assign(new Error('Thread not found'), { status: 404 });
    return known;
  };
  const metadata = threadId => ({ inboxReviewSession: sessionId, inboxReviewConversation: threadId.replace(/^thread-/, '') });
  const bb = {
    pluginId: 'inbox-zero',
    storage: { database: () => db, migrate: (database, migrations) => migrations.forEach(sql => database.exec(sql)) },
    sdk: {
      projects: { list: async () => [{ id: 'personal', kind: 'personal' }] },
      plugins: { async callRpc({ pluginId, method, input }) {
        if (pluginId === 'fastmail') return fixture.world.call(method, input);
        if (pluginId === 'checklist' && method === 'checklist_get') return { todos: thread(input.threadId).todos, pinned: true };
        if (pluginId === 'checklist' && method === 'checklist_progress')
          return Object.fromEntries(input.keys.map(key => [key, planProgress(thread(key).todos)]));
        if (pluginId === 'gtd') return {};
        throw new Error('Unexpected synthetic RPC');
      } },
      threads: {
        async get({ threadId }) {
          const known = thread(threadId);
          return { id: threadId, originPluginId: 'inbox-zero', status: known.busy ? 'active' : 'idle', archivedAt: null, environmentId: 'env' };
        },
        async getPluginMetadata({ threadId }) { thread(threadId); return metadata(threadId); },
        async list({ archived, offset }) { return archived || offset ? [] : [...fixture.threads.keys()].map(id => ({ id })); },
        async experimental_listPluginMetadata({ threadIds }) {
          return { threads: threadIds.map(threadId => ({ threadId, metadata: metadata(threadId) })) };
        },
        async send({ threadId, input }) {
          const known = thread(threadId);
          known.prompts.push(input.map(part => part.text).join(''));
          known.busy = true;
        },
        async unarchive() {},
        queuedMessages: { async list() { return []; } },
        interactions: { async list() { return []; } },
      },
    },
    rpc: { register(_contract, handlers) { rpc = handlers; } },
    agents: { configure() {}, registerTool(tool) { tools.set(tool.name, tool); } },
    log: { warn(message) { warnings.push(message); } },
    onDispose(fn) { dispose = fn; },
  };
  const start = () => registerDeck(bb, async () => null, async () => ({}));
  start();
  return {
    sessionId, warnings,
    rpc: (name, input) => rpc[name](input, { experimental_caller: { kind: 'client' } }),
    async restart() { await dispose(); start(); },
    /** Call an agent tool as an authorized agent outside the email's own thread. */
    async tool(name, input) {
      const tool = tools.get(name);
      const result = await tool.execute(tool.parameters.parse(input), { threadId: 'synthetic-agent' });
      return typeof result === 'string' ? { value: JSON.parse(result) } : { error: result.content[0].text };
    },
    async dispose() { await dispose(); db.close(); },
  };
}
