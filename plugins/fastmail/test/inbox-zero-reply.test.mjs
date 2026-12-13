import assert from 'node:assert/strict';
import test from 'node:test';
import { inboxZeroOwnMessages, inboxZeroReply } from '../inbox-zero-reply.ts';

const accountId = 'u10203040';
const original = 'Moriginal';
const auth = 'SYNTHETIC_TOKEN';
const at = '2026-12-10T19:00:00Z';
const capability = 'urn:ietf:params:jmap:mail';
const respondent = 'teacher@example.org';
const inbox = 'inbox', archive = 'archive', drafts = 'drafts', sent = 'sent', label = 'label';
const addr = email => [{ email }];
const make = (id, box, parent, from, to, kws = {}) => ({
  id, blobId: 'B' + id, threadId: 'Tsame', subject: 'Synthetic conversation', receivedAt: at, mailboxIds: { [box]: true },
  keywords: kws, messageId: [id + '@example.org'], inReplyTo: parent ? [parent + '@example.org'] : null,
  from: addr(from), replyTo: null, to: addr(to), cc: null,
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
rows.Mright.to = addr('another-recipient@example.org');
rows.Mright.cc = addr(respondent);
rows.MrightCopy = { ...rows.Mright, id: 'MrightCopy', blobId: 'duplicateBlob' };
rows.MresponseCopy = { ...rows.Mresponse, id: 'MresponseCopy' };
rows.MrightConflict = { ...rows.Mright, id: 'MrightConflict', to: addr('different-recipient@example.org') };
function allowProvider(conflicting = false) { return function provider(url, init) {
  assert.equal(init.headers.Authorization, 'Bearer ' + auth);
  if (url.endsWith('/session')) return Response.json({
    apiUrl: 'https://api.fastmail.com/jmap/api/', username: 'reader@example.org', primaryAccounts: { [capability]: accountId },
    accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
  });
  const [[method, input, tag]] = JSON.parse(init.body).methodCalls;
  assert.equal(input.accountId, accountId);
  const result = data => Response.json({ methodResponses: [[method, { ...data, accountId }, tag]] });
  if (method === 'Mailbox/get') return result({
    notFound: [], list: [inbox, archive, drafts, sent, label].map(id => ({
      id, name: id, role: id === label ? null : id, parentId: null, myRights: { mayReadItems: true },
    })),
  });
  if (method === 'Email/get') {
    assert.equal(input.properties.includes('bodyValues'), false);
    return result({ notFound: [], list: input.ids.map(id => rows[id]) });
  }
  assert.equal(method, 'Email/query');
  assert.equal(input.filter.header[0], 'In-Reply-To');
  const ids = input.filter.inMailbox === sent ? ['Mothertopic', 'Mforeign', 'MrightCopy', 'Mright', ...(conflicting ? ['MrightConflict'] : [])] :
    input.filter.inMailbox === drafts ? ['Mdraft'] : ['MunrelatedSender', 'MresponseCopy', 'Mresponse'];
  return result({ ids, total: ids.length });
}; }

test('reply traces coalesce exact copies and admit a verified reply-all after archive', async () => {
  const reply = await inboxZeroReply(auth, allowProvider(), AbortSignal.timeout(3000), { accountId, emailId: original });
  assert.deepEqual(reply.source.mailboxIds, [archive]);
  const result = await reply.trace('2026-12-10T18:00:00Z');
  assert.deepEqual(result.sent.map(item => item.id), ['Mright']);
  assert.deepEqual(result.responses.map(item => item.id), ['Mresponse']);
  assert.deepEqual(result.drafts.map(item => item.id), ['Mdraft']);
});

test('a shared Message-ID does not coalesce conflicting recipients', async () => {
  const reply = await inboxZeroReply(auth, allowProvider(true), AbortSignal.timeout(3000), { accountId, emailId: original });
  const result = await reply.trace('2026-12-10T18:00:00Z');
  assert.deepEqual(result.sent.map(item => item.id), ['Mright', 'MrightConflict']);
  assert.equal(result.sent[0].rfcId, result.sent[1].rfcId);
  assert.notEqual(result.sent[0].copyKey, result.sent[1].copyKey);
  assert.deepEqual(result.responses, []);
  const selected = await reply.trace('2026-12-10T18:00:00Z', 'Mright');
  assert.deepEqual(selected.responses, []);
  assert.equal(selected.incomplete, true);
});

test('own messages admit only the owner’s drafts and sent copies in the reviewed conversation', async () => {
  const mail = {
    Moriginal: rows.Moriginal,
    Mdraft: rows.Mdraft,
    Mforward: { ...make('Mforward', drafts, null, 'reader@example.org', 'family@example.org', { '$draft': true }) },
    Msent: { ...make('Msent', sent, original, 'reader@example.org', respondent), sentAt: at },
    MsentWithLabel: { ...make('MsentWithLabel', sent, original, 'reader@example.org', respondent), mailboxIds: { [sent]: true, [label]: true } },
    MsentWithoutReply: make('MsentWithoutReply', sent, null, 'reader@example.org', respondent),
    Mresponse: { ...rows.Mresponse, from: [{ email: respondent, name: 'Synthetic\u0007 Teacher' }] },
    MspoofedInbox: make('MspoofedInbox', inbox, original, 'reader@example.org', 'reader@example.org'),
    MsameName: { ...make('MsameName', inbox, original, 'another@example.org', 'reader@example.org'),
      from: [{ email: 'another@example.org', name: 'Reader Example' }] },
    MforeignDraft: make('MforeignDraft', drafts, original, 'another@example.org', respondent, { '$draft': true }),
    MundraftedDraftBox: make('MundraftedDraftBox', drafts, original, 'reader@example.org', respondent),
    MsentAndInbox: { ...make('MsentAndInbox', sent, original, 'reader@example.org', respondent), mailboxIds: { [sent]: true, [inbox]: true } },
    MotherThread: { ...make('MotherThread', sent, original, 'reader@example.org', respondent), threadId: 'Tother' },
    MjunkDraft: make('MjunkDraft', drafts, original, 'reader@example.org', respondent, { '$draft': true, '$junk': true }),
  };
  const methods = [];
  const provider = (url, init) => {
    if (url.endsWith('/session')) return allowProvider()(url, init);
    const [[method, input, tag]] = JSON.parse(init.body).methodCalls;
    methods.push(method);
    assert.ok(['Mailbox/get', 'Email/get', 'Identity/get'].includes(method), 'read-only methods only');
    if (method !== 'Email/get') return allowProvider()(url, init);
    assert.deepEqual(input.properties, ['id', 'threadId', 'mailboxIds', 'keywords', 'from', 'sentAt', 'inReplyTo']);
    const found = input.ids.filter(id => mail[id]);
    return Response.json({ methodResponses: [[method, { accountId, list: found.map(id => mail[id]),
      notFound: input.ids.filter(id => !mail[id]) }, tag]] });
  };
  const emailIds = [...Object.keys(mail).filter(id => id !== original), 'Mdeleted'];
  const result = await inboxZeroOwnMessages(auth, provider, AbortSignal.timeout(3000), { accountId, emailId: original, emailIds });
  assert.deepEqual(result.own, ['Mdraft', 'Mforward', 'Msent', 'MsentWithoutReply']);
  assert.deepEqual(result.sentReplies, [{ id: 'Msent', sentAt: at }, { id: 'MsentWithLabel' }]);
  assert.deepEqual(result.others.filter(row => row.incoming), [
    { id: 'Mresponse', incoming: true, sender: { email: respondent, name: 'Synthetic Teacher' } },
    { id: 'MsameName', incoming: true, sender: { email: 'another@example.org', name: 'Reader Example' } },
  ]);
  assert.deepEqual(result.others.find(row => row.id === 'MspoofedInbox'), { id: 'MspoofedInbox', sender: null });
  assert.equal(result.others.some(row => row.id === 'Mdeleted' || result.own.includes(row.id)), false);
  assert.equal(result.others.length, emailIds.length - 1 - result.own.length);
  assert.ok(methods.every(method => method.endsWith('/get')));
  await assert.rejects(inboxZeroOwnMessages(auth, provider, AbortSignal.timeout(3000), { accountId: 'u99999999', emailId: original, emailIds }));
});
