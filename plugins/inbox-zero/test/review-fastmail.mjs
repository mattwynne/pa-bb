import { syntheticTopic } from './synthetic-topic.mjs';
// Run after building Fastmail and installing Inbox Zero's test dependencies.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createRequire } from 'node:module';
import fastmail from '../../fastmail/dist/server.js';
import { decisionDeck } from '../deck.ts';
import { reviewMail } from '../review-mail.ts';

const requireFastmail = createRequire(new URL('../../fastmail/package.json', import.meta.url));
const { createFakePluginHost } = await import(requireFastmail.resolve('@get-bb/plugin-sdk/testing'));

test('Fastmail account churn during preview and the original body read still yields a ready Review card', async t => {
  const accountId = 'u12345678';
  const mailboxId = 'inbox';
  const conversationId = 'Tvenue';
  const emailId = 'Mbooking';
  const capability = 'urn:ietf:params:jmap:mail';
  const message = { id: emailId, threadId: conversationId, blobId: 'Bbooking', subject: 'Venue booking',
    receivedAt: '2026-01-01T00:00:00Z', mailboxIds: { inbox: true }, keywords: {}, from: [{ email: 'venue@example.test' }],
    textBody: [{ partId: '1', type: 'text/plain' }], bodyValues: {
      '1': { value: 'The venue is available on Saturday.', isTruncated: false, isEncodingProblem: false },
    } };
  const host = createFakePluginHost({ pluginId: 'fastmail', settings: { jmapApiToken: 'synthetic-token' } });
  t.after(() => host.harness.lifecycle.dispose());
  let writes = 0;
  let bodyReads = 0;
  let memberIds = [emailId];
  let state = 0;
  await fastmail(host.bb, undefined, async (url, init) => {
    if (url.endsWith('/session')) return Response.json({
      apiUrl: 'https://api.fastmail.com/jmap/api/', primaryAccounts: { [capability]: accountId },
      accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
    });
    const [[method, args, tag]] = JSON.parse(init.body).methodCalls;
    assert.equal(args.accountId, accountId);
    const reply = result => Response.json({ methodResponses: [[method, { ...result, accountId }, tag]] });
    switch (method) {
      case 'Mailbox/get': return reply({ list: ['inbox', 'archive'].map(role => ({
        id: role, role, name: role, parentId: null, myRights: { mayReadItems: true, mayAddItems: true, mayRemoveItems: true },
      })), notFound: [] });
      case 'Email/query':
        assert.deepEqual(args.filter, { subject: message.subject });
        return reply({ ids: [emailId], position: 0, total: 1, queryState: 'stable-search' });
      case 'Thread/get': return reply({ list: [{ id: conversationId, emailIds: memberIds }], notFound: [] });
      case 'Email/get':
        // A different conversation changes between every Email/get, including during body reads.
        if (args.fetchTextBodyValues) bodyReads++;
        return reply({ state: String(++state), list: args.ids.map(id => id === emailId ? message : {
          ...message, id, blobId: 'Bnew', mailboxIds: { archive: true },
        }), notFound: [] });
      case 'Email/set':
        writes++;
        assert.fail('An archive write was dispatched');
      default: assert.fail(method);
    }
  });
  const call = (method, input) => host.harness.behavior.callRpc(method, input, {
    experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' },
  });
  const mail = async (method, input, schema) => schema.parse(await call(method, input));
  const rows = [{ conversationId, emailId, subject: message.subject }];
  const diagnostics = [];
  const diagnose = (...failure) => diagnostics.push(failure);
  const review = reviewMail(mail);
  let stateOnDisk = { revision: 0, session: null };
  const deck = decisionDeck({ read: () => structuredClone(stateOnDisk), save: state => { stateOnDisk = structuredClone(state); } }, {
    review, diagnose,
    folder: async () => ({ folder: 'Inbox', inbox: true, projectId: 'personal' }),
    page: async () => ({ status: 'page', state: 'stable-inbox', total: 1, rows }),
    conversation: async () => ({ rows }),
    membership: async (_mailbox, emailIds) =>
      (await call('inboxZeroReviewMetadata', { accountId, mailboxId, emailIds, skim: false })).rows,
    find: async () => undefined, parent: async () => 'parent', reopen: async () => true,
    spawn: async () => 'thread', matches: async threadId => threadId === 'thread',
    state: async () => ({ busy: true, pending: [] }), send: async () => {}, archive: async () => assert.fail('Unexpected thread archive'),
    checklist: async () => ({ pinned: true, todos: [] }), progress: async keys => Object.fromEntries(keys.map(key => [key, { done: 0, total: 0 }])),
  });
  t.after(() => deck.dispose());
  const view = () => deck.view().session;
  const until = async predicate => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
      await deck.wake();
      await setImmediate();
    }
    assert.ok(predicate(), JSON.stringify(diagnostics));
  };
  await deck.start({ accountId, mailboxId });
  await until(() => view().conversations[0]?.threadId === 'thread');
  const sessionId = view().id;
  await deck.searchMail('thread', sessionId, conversationId, { filter: { subject: message.subject } });
  const body = await deck.reviewOriginal('thread', sessionId, conversationId, emailId);
  await deck.selectGroup('thread', sessionId, conversationId, { conversationIds: [], topic: syntheticTopic(message.subject, [emailId]) });
  assert.equal(body.text, 'The venue is available on Saturday.');
  assert.equal(bodyReads, 1);
  await deck.ready('thread', sessionId, conversationId, { brief: 'Venue availability confirmed.', excerpt: body.text });
  await until(() => view().current === conversationId);
  const [card] = view().conversations;
  assert.equal(card.status, 'ready');
  assert.equal(view().attentionCount, 0);
  assert.equal(card.card.excerpt, body.text);
  assert.equal(writes, 0);

  memberIds = [...memberIds, 'Mnew'];
  // Approval checks the reviewed conversation again before accepting the decision.
  await assert.rejects(deck.approve({ sessionId, conversationId, fingerprint: card.card.plan.fingerprints.archive,
    requestId: randomUUID(), archive: true }, 'thread'), /The plan changed, look again/);
  assert.equal(view().conversations[0].status, 'preparing');
  assert.equal(writes, 0, 'a reply in the reviewed conversation prevents the archive');
});
