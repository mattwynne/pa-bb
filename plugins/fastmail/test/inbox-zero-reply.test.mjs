import assert from 'node:assert/strict';
import test from 'node:test';
import { draftedEmailId, inboxZeroReply } from '../inbox-zero-reply.ts';

const accountId = 'u10203040';
const original = 'Moriginal';
const auth = 'SYNTHETIC_TOKEN';
const at = '2026-12-10T19:00:00Z';
const capability = 'urn:ietf:params:jmap:mail';
const respondent = 'teacher@example.org';
const inbox = 'inbox', archive = 'archive', drafts = 'drafts', sent = 'sent';
const addr = email => [{ email }];
const make = (id, box, parent, from, to, kws = {}) => ({
  id, blobId: 'B' + id, threadId: 'Tsame', subject: 'Synthetic conversation', receivedAt: at, mailboxIds: { [box]: true },
  keywords: kws, messageId: [id + '@example.org'], inReplyTo: parent ? [parent + '@example.org'] : null,
  from: addr(from), replyTo: null, to: addr(to),
});
const rows = {
  Moriginal: make(original, archive, null, respondent, 'reader@example.org'),
  Mright: make('Mright', sent, original, 'reader@example.org', respondent),
  Mothertopic: make('Mothertopic', sent, 'Melsewhere', 'reader@example.org', respondent),
  Mforeign: make('Mforeign', sent, original, 'another@example.org', respondent),
  MunrelatedSender: make('MunrelatedSender', inbox, 'Mright', 'someoneelse@example.org', 'reader@example.org'),
  Mresponse: make('Mresponse', inbox, 'Mright', respondent, 'reader@example.org'),
  Mdraft: make('Mdraft', drafts, original, 'reader@example.org', respondent, { '$draft': true }),
};
function provider(url, init) {
  assert.equal(init.headers.Authorization, 'Bearer ' + auth);
  if (url.endsWith('/session')) return Response.json({
    apiUrl: 'https://api.fastmail.com/jmap/api/', username: 'reader@example.org', primaryAccounts: { [capability]: accountId },
    accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
  });
  const [[method, input, tag]] = JSON.parse(init.body).methodCalls;
  assert.equal(input.accountId, accountId);
  const result = data => Response.json({ methodResponses: [[method, { ...data, accountId }, tag]] });
  if (method === 'Mailbox/get') return result({
    notFound: [], list: [inbox, archive, drafts, sent].map(role => ({
      id: role, name: role, role, parentId: null, myRights: { mayReadItems: true },
    })),
  });
  if (method === 'Email/get') {
    assert.equal(input.properties.includes('bodyValues'), false);
    return result({ notFound: [], list: input.ids.map(id => rows[id]) });
  }
  assert.equal(method, 'Email/query');
  assert.equal(input.filter.header[0], 'In-Reply-To');
  const ids = input.filter.inMailbox === sent ? ['Mothertopic', 'Mforeign', 'Mright'] :
    input.filter.inMailbox === drafts ? ['Mdraft'] : ['MunrelatedSender', 'Mresponse'];
  return result({ ids, total: ids.length });
}

test('reply traces keep exact ancestry and recipient when the original is already archived', async () => {
  const reply = await inboxZeroReply(auth, provider, AbortSignal.timeout(3000), { accountId, emailId: original });
  assert.deepEqual(reply.source.mailboxIds, [archive]);
  const result = await reply.trace('2026-12-10T18:00:00Z');
  assert.deepEqual(result.sent.map(item => item.id), ['Mright']);
  assert.deepEqual(result.responses.map(item => item.id), ['Mresponse']);
  assert.deepEqual(result.drafts.map(item => item.id), ['Mdraft']);
  assert.equal(await reply.exactDraft('Mdraft'), true);
  assert.equal(await reply.exactDraft('Mright'), false);
});

test('draft metadata requires a single consistent provider receipt', () => {
  assert.equal(draftedEmailId({ content: [{ type: 'text', text: '{"id":"Mdraft"}' }], structuredContent: { id: 'Mdraft' } }), 'Mdraft');
  assert.equal(draftedEmailId({ content: [{ type: 'text', text: '{"id":"Mother"}' }], structuredContent: { id: 'Mdraft' } }), undefined);
});
