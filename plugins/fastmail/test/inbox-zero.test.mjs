import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../dist/server.js';

const accountId = 'u10203040';
const token = 'SYNTHETIC_PRIVATE_TOKEN';
const capability = 'urn:ietf:params:jmap:mail';
const caller = { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } };
const emailId = 'Mfixture';

test('Review pages verify one query state and bounded skim reports removed membership', async () => {
  const host = createFakePluginHost({ pluginId: 'fastmail', settings: { jmapApiToken: token } });
  const mail = Array.from({ length: 116 }, (_, i) => ({
    id: 'M' + (i + 1), threadId: i === 26 ? 'T1' : 'T' + (i + 1), subject: 'Synthetic ' + i,
    receivedAt: '2026-11-29T10:00:00Z', mailboxIds: { inbox: true },
    from: [{ email: 'supplier@example.test' }], preview: 'x'.repeat(500),
  }));
  const before = '2026-12-01T00:00:00Z';
  let state = 'start';
  let changeDuringRead = false;
  let invalidThread = false;
  const logs = [];
  host.bb.log.warn = (...fields) => logs.push(fields.join(' '));
  try {
    await plugin(host.bb, undefined, async (url, init) => {
      if (url.endsWith('/session')) return Response.json({
        apiUrl: 'https://api.fastmail.com/jmap/api/', primaryAccounts: { [capability]: accountId },
        accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
      });
      const [[method, input, tag]] = JSON.parse(init.body).methodCalls;
      assert.equal(input.accountId, accountId);
      const reply = data => Response.json({ methodResponses: [[method, { ...data, accountId }, tag]] });
      if (method === 'Mailbox/get') return reply({ list: [{ id: 'inbox', role: 'inbox', name: 'Inbox', parentId: null,
        myRights: { mayReadItems: true } }] });
      if (method === 'Email/query') {
        assert.deepEqual(input.filter, { inMailbox: 'inbox', before });
        assert.ok(input.limit <= 25);
        const eligible = mail.filter(row => row.mailboxIds.inbox && row.receivedAt < input.filter.before);
        if (!input.sort[0].isAscending) eligible.reverse();
        const position = input.position ?? 0;
        return reply({ position, total: eligible.length, queryState: state, ids: eligible.slice(position, position + input.limit).map(row => row.id) });
      }
      if (method === 'Thread/get') {
        assert.deepEqual(input.ids, ['T1']);
        return reply({ list: [{ id: 'T1', emailIds: ['M27', 'M1', 'M6', 'Mnew'] }], notFound: [] });
      }
      assert.equal(method, 'Email/get');
      assert.ok(input.ids.length <= 25);
      assert.ok(!input.properties.includes('bodyValues'));
      if (changeDuringRead) {
        changeDuringRead = false;
        mail[5].mailboxIds = { archive: true };
        mail.push({ ...mail[0], id: 'Mnew', receivedAt: '2026-12-01T00:00:01Z' });
        state = 'changed';
      }
      const list = mail.filter(row => input.ids.includes(row.id)).reverse().map(row =>
        ['M6', 'Mnew'].includes(row.id) && input.properties.includes('receivedAt')
          ? { ...row, threadId: invalidThread ? 'PRIVATE_CONVERSATION' : 'T1' } : row);
      return reply({ state, list, notFound: input.ids.filter(id => !list.some(row => row.id === id)) });
    });
    const read = (method, input, context = caller) => host.harness.behavior.callRpc(method, input, context);
    const pageInput = { accountId, mailboxId: 'inbox', order: 'oldest', before };
    const first = await read('inboxZeroReviewPage', pageInput);
    assert.equal(first.total, 116);
    assert.equal(first.rows[0].emailId, 'M1');
    assert.equal(first.rows.at(-1).emailId, 'M25');
    assert.equal(first.rows[0].preview, undefined);
    changeDuringRead = true;
    const cursor = { state: first.state, offset: 25 };
    assert.deepEqual(await read('inboxZeroReviewPage', { ...pageInput, cursor }), { status: 'changed' });
    assert.deepEqual(await read('inboxZeroReviewPage', { ...pageInput, cursor }), { status: 'changed' });
    const newest = await read('inboxZeroReviewPage', { ...pageInput, order: 'newest' });
    assert.equal(newest.total, 115);
    assert.equal(newest.rows[0].emailId, 'M116');
    const metadata = { accountId, mailboxId: 'inbox', emailIds: ['M1', 'M6', 'Mmissing'], skim: true };
    const { rows } = await read('inboxZeroReviewMetadata', metadata);
    assert.equal(rows.length, 2);
    assert.equal(rows.find(row => row.emailId === 'M6').inFolder, false);
    assert.equal(rows.find(row => row.emailId === 'M1').skim.preview.length, 256);
    const conversation = { ...pageInput, conversationId: 'T1' };
    const exact = await read('inboxZeroReviewConversation', conversation);
    assert.deepEqual(exact.rows.map(row => row.emailId).sort(), ['M1', 'M27']);
    assert.ok(exact.rows.every(row => row.conversationId === 'T1'));
    invalidThread = true;
    await assert.rejects(read('inboxZeroReviewConversation', conversation), /review evidence is unavailable/);
    await assert.rejects(read('inboxZeroReviewConversation', conversation, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    await assert.rejects(read('inboxZeroReviewPage', { ...pageInput, accountId: 'u123456789' }), /review evidence is unavailable/);
    await assert.rejects(read('inboxZeroReviewMetadata', { ...metadata, mailboxId: 'unknown' }), /review evidence is unavailable/);
    await assert.rejects(read('inboxZeroReviewPage', pageInput, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    assert.deepEqual(logs, ['Fastmail inbox_zero_review_conversation state_changed',
      'Fastmail inbox_zero_review_page account_mismatch', 'Fastmail inbox_zero_review_metadata mailbox_unavailable']);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('the cycle backfill RPC admits only the bound Inbox Zero account and returns only durations', async () => {
  const username = 'Login@example.test';
  const password = 'SYNTHETIC_IMAP_SECRET';
  const receivedAt = '2026-11-29T10:00:00Z';
  const received = Date.parse(receivedAt);
  const input = { accountId, from: received, to: received + 86_400_000 };
  const saved = received + 52 * 60_000;
  const host = createFakePluginHost({ pluginId: 'fastmail', agentSkillIds: ['fastmail-jmap'],
    settings: { jmapApiToken: token, imapUsername: username, imapAppPassword: password } });
  let scans = 0;
  try {
    await plugin(host.bb, undefined, async (url, init) => {
      if (url.endsWith('/session')) return Response.json({ username, apiUrl: 'https://api.fastmail.com/jmap/api/',
        primaryAccounts: { [capability]: accountId },
        accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
      });
      const [[method, args, tag]] = JSON.parse(init.body).methodCalls;
      assert.equal(args.accountId, accountId);
      const result = method === 'Mailbox/get' ? { list: ['archive', 'inbox'].map(role => ({
        id: role, name: role, role, parentId: null, myRights: { mayReadItems: true },
      })) } : method === 'Email/query' ? { queryState: 'stable' }
        : { list: [{ id: emailId, mailboxIds: { archive: true }, receivedAt }], notFound: [] };
      return Response.json({ methodResponses: [[method, { ...result, accountId }, tag]] });
    }, undefined, undefined, async settings => {
      scans++;
      assert.equal(settings.username, username);
      assert.equal(settings.password, password);
      assert.equal(settings.from, input.from);
      assert.equal(settings.to, input.to);
      assert.equal(settings.mailboxId, 'archive');
      return { searched: 1, candidates: 1, dates: new Map([[emailId, { saved, internal: received }]]) };
    });
    const read = (args, context = caller) => host.harness.behavior.callRpc('inboxZeroArchiveCycleRead', args, context);
    await assert.rejects(read(input, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    assert.deepEqual(await read({ ...input, accountId: 'u9876543' }), { status: 'unavailable', reason: 'identity' });
    assert.equal(scans, 0);
    const result = await read(input);
    assert.deepEqual(result, { status: 'verified', searched: 1, candidates: 1, pairs: [{ savedAt: saved, durationMs: saved - received }] });
    assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_|Mfixture|example\.test/);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('Archive polling uses the dedicated opt-in, checks the JMAP login and rechecks the Archive state', async () => {
  const login = 'login@example.test';
  const password = 'SYNTHETIC_IMAP_SECRET';
  const previousStartedAt = Date.now() - 15 * 60_000;
  const savedAt = previousStartedAt + 5 * 60_000;
  for (const outcome of ['off', 'account_mismatch', 'verified', 'archive_changed', 'read_failed']) {
    const host = createFakePluginHost({
      pluginId: 'fastmail', agentSkillIds: ['fastmail-jmap'],
      settings: { jmapApiToken: token,
        ...(outcome === 'off' ? { carddavUsername: login, carddavAppPassword: 'SYNTHETIC_CARDDAV_SECRET' }
          : { imapUsername: login, imapAppPassword: password }) },
    });
    const log = [];
    host.bb.log.warn = (...args) => log.push(args.join(' '));
    let imapReads = 0;
    let confirmations = 0;
    try {
      await plugin(host.bb, undefined, async (url, init) => {
        if (url.endsWith('/session')) return Response.json({
          username: outcome === 'account_mismatch' ? 'other@example.test' : login,
          apiUrl: 'https://api.fastmail.com/jmap/api/', primaryAccounts: { [capability]: accountId },
          accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
        });
        const [[method, input, tag]] = JSON.parse(init.body).methodCalls;
        assert.equal(input.accountId, accountId);
        const reply = data => Response.json({ methodResponses: [[method, { ...data, accountId }, tag]] });
        if (method === 'Mailbox/get') return reply({ list: ['archive', 'inbox'].map(role => ({
          id: role, name: role, role, parentId: null, myRights: { mayReadItems: true },
        })) });
        if (method === 'Email/queryChanges') return reply({
          oldQueryState: 'baseline', newQueryState: 'observed', total: 1, added: [{ id: emailId, index: 0 }], removed: [],
        });
        if (method === 'Email/get') {
          assert.deepEqual(input.properties, ['id', 'mailboxIds', 'receivedAt']);
          return reply({ list: [{ id: emailId, mailboxIds: { archive: true }, receivedAt: new Date(previousStartedAt - 60_000).toISOString() }] });
        }
        assert.equal(method, 'Email/query');
        assert.deepEqual(input.filter, { inMailbox: 'archive' });
        assert.equal(input.limit, 0);
        confirmations++;
        return reply({ queryState: outcome === 'archive_changed' ? 'changed_again' : 'observed' });
      }, undefined, async input => {
        imapReads++;
        assert.equal(input.username, login);
        assert.equal(input.password, password);
        assert.equal(input.mailboxId, 'archive');
        assert.deepEqual(input.candidates.map(row => row.id), [emailId]);
        assert.equal(input.window.after, previousStartedAt);
        if (outcome === 'read_failed') throw new Error('SYNTHETIC_PRIVATE_IMAP_ERROR');
        return new Map([[emailId, savedAt]]);
      });
      const result = await host.harness.behavior.callRpc('inboxZeroArchivePoll', {
        accountId, cursor: { mailboxId: 'archive', state: 'baseline' }, previousStartedAt,
      }, caller);
      assert.equal(result.status, 'observed');
      assert.equal(result.added.length, 1);
      assert.equal(result.added[0].savedAt, outcome === 'verified' ? savedAt : undefined);
      assert.equal(imapReads, ['off', 'account_mismatch'].includes(outcome) ? 0 : 1);
      assert.equal(confirmations, ['verified', 'archive_changed'].includes(outcome) ? 1 : 0);
      const status = await host.harness.behavior.callRpc('status', null);
      assert.equal(status.archiveDates, outcome === 'archive_changed' ? 'no_dates' : outcome);
      const toolStatus = await host.harness.behavior.callAgentTool('fastmail_archive_date_status', {});
      assert.deepEqual(JSON.parse(toolStatus), { status: status.archiveDates });
      for (const key of ['imapUsername', 'imapAppPassword'])
        assert.equal(host.harness.inspection.registrations.settingsDescriptors[key].secret, true);
      assert.deepEqual(log, ({
        account_mismatch: ['Fastmail archive_imap_identity login_mismatch'],
        archive_changed: ['Fastmail archive_imap_confirm archive_changed'],
        read_failed: ['Fastmail archive_imap_read unknown'],
      })[outcome] ?? []);
      assert.doesNotMatch(JSON.stringify({ status, result, log }), /SYNTHETIC_|Mfixture|example\.test/);
    } finally { await host.harness.lifecycle.dispose(); }
  }
});

async function fixture({ onlyInbox = false, standingAction, onlyCustom = false, mime, plain,
  htmlTruncated = false, changeOnHtml, oversizeBatch = false, parts } = {}) {
  let mailboxIds = onlyCustom ? { work: true } : onlyInbox ? { inbox: true } : { inbox: true, work: true };
  let keywords = { $flagged: true };
  let mode = 'ordinary';
  let writes = 0;
  let readbacks = 0;
  let dispatched = false;
  let state = '1';
  let threadIds = [emailId];
  const calls = [];
  let churn = false;
  let threadReads = 0;
  const bodyBatches = [];
  const htmlReads = [];
  const log = [];
  const host = createFakePluginHost({
    pluginId: 'fastmail', settings: { jmapApiToken: token },
  });
  const original = host.bb.log.warn;
  host.bb.log.warn = (...args) => { log.push(args.join(' ')); original(...args); };
  await plugin(host.bb, undefined, async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    if (url.endsWith('/session')) return Response.json({
      apiUrl: 'https://api.fastmail.com/jmap/api/', primaryAccounts: { [capability]: accountId },
      accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
    });
    const [[method, input, tag]] = JSON.parse(init.body).methodCalls;
    calls.push([method, input.ids]);
    if (churn && method === 'Email/get') state += '-churn';
    assert.equal(input.accountId, accountId);
    const reply = data => Response.json({ methodResponses: [[method, { ...data, accountId }, tag]] });
    switch (method) {
      case 'Mailbox/get': {
        if (input.properties.includes('totalEmails')) return reply({ list: [
          ['inbox', 'Localized Inbox', 'inbox', null, 21, true], ['archive', 'Localized Archive', 'archive', null, 153, true],
          ['feed', 'Feed', null, null, 0, true], ['screener', 'Screener', null, 'inbox', 11, true],
          ['work', 'Paperwork', null, null, 18, false], ['child', 'Paperwork', null, 'inbox', 3, true],
          ['nested', 'Feed', null, 'work', 9, true],
        ].map(([id, name, role, parentId, totalEmails, mayReadItems]) => ({
          id, name, role, parentId, totalEmails, myRights: { mayReadItems },
        })), notFound: [] });
        return reply({
        list: [
          ['inbox', 'Inbox', 'inbox'], ['work', 'Paperwork', null], ['archive', 'Localized Archive', 'archive'],
          ...(standingAction ? [['trash', 'Localized Trash', 'trash']] : []),
        ].map(([id, name, role]) => ({ id, name, role, parentId: null, myRights: { mayReadItems: true, mayAddItems: true, mayRemoveItems: true } })),
        notFound: [],
      });
      }
      case 'Email/query':
        if (input.filter.operator === 'AND') {
          assert.equal(input.limit, 10);
          assert.equal(input.calculateTotal, true);
          assert.ok(input.filter.conditions[1].conditions.some(item => item.subject === 'school concert'));
          assert.ok(input.filter.conditions[1].conditions.some(item => item.header?.join(' ') === 'References anchor@example.org'));
          return reply({ ids: [emailId, 'Mother'], total: 2 });
        }
        assert.deepEqual(input.filter, { inMailbox: 'work' });
        assert.deepEqual(input.sort, [{ property: 'receivedAt', isAscending: false }]);
        assert.equal(input.limit, 5);
        return reply({ ids: [emailId], position: 0 });
      case 'Thread/get':
        assert.ok(!dispatched || mode !== 'sibling', 'archive readback only checks the exact message');
        threadReads++;
        return reply({ list: [{ id: 'Tfixture', emailIds: mode === 'unstable' && threadReads % 2 === 0
          ? [...threadIds, 'Mlate'] : threadIds }], notFound: [] });
      case 'Email/get':
        if (dispatched) {
          readbacks++;
          if (mode === 'unavailable') return new Response('SYNTHETIC_PRIVATE_RESPONSE', { status: 503 });
        }
        if (input.fetchHTMLBodyValues) {
          assert.equal(input.ids.length, 1);
          htmlReads.push(...input.ids);
        } else if (input.fetchTextBodyValues) bodyBatches.push(input.ids.length);
        if (input.fetchTextBodyValues) assert.equal(input.maxBodyValueBytes, 128 * 1024);
        if (oversizeBatch && input.fetchTextBodyValues && input.ids.length > 1) return new Response('x'.repeat(4 * 1024 * 1024 + 1));
        const html = mime && Buffer.from(mime.split('\r\n\r\n')[1].replace(/\s/g, ''), 'base64').toString('utf8');
        const part = (partId, type) => ({ partId, type });
        const value = (value, isTruncated = false, isEncodingProblem = false) => ({ value, isTruncated, isEncodingProblem });
        const plainPart = part('1.1', 'text/plain');
        const htmlPart = part('1.2', 'text/html');
        return reply({
        state, notFound: input.ids.filter(id => id === 'Mmissing'), list: input.ids.filter(id => id !== 'Mmissing').map(id => ({
          id, blobId: input.fetchHTMLBodyValues && changeOnHtml === 'blob' ? 'Bdifferent' : 'B' + id,
          threadId: id === 'Mother' || dispatched && mode === 'changed_identity' ||
            input.fetchHTMLBodyValues && changeOnHtml === 'conversation' ? 'Tother' : 'Tfixture',
          mailboxIds: mode === 'delayed' && readbacks === 1 ? { ...mailboxIds, inbox: true } : mailboxIds,
          keywords, receivedAt: '2026-12-01T12:00:00Z',
          ...(input.properties.includes('subject') ? { subject: 'Synthetic bulletin' } : {}),
          ...(input.properties.includes('to') ? { to: [{ email: 'recipient@example.test' }] } : {}),
          ...(input.properties.includes('attachments') ? { attachments: [{ name: 'Synthetic.PDF' }] } : {}),
          ...(input.properties.includes('messageId') ? { messageId: ['anchor@example.org'], inReplyTo: null, references: null } : {}),
          ...(input.fetchTextBodyValues && parts && id === emailId ? {
            textBody: parts.map(([partId, type]) => part(partId, type)),
            ...(input.fetchHTMLBodyValues ? { htmlBody: parts.map(([partId, type]) => part(partId, type)) } : {}),
            bodyValues: Object.fromEntries(parts.filter(([, , text]) => text !== undefined).map(([partId, , text]) => [partId, value(text)])),
          } : input.fetchTextBodyValues && html !== undefined && id === emailId ? {
            textBody: [plain ? plainPart : htmlPart], ...(input.fetchHTMLBodyValues ? { htmlBody: [htmlPart] } : {}),
            bodyValues: { ...(plain ? { '1.1': value(plain.text, plain.truncated, plain.encodingProblem) } : {}),
              ...(!plain || input.fetchHTMLBodyValues ? { '1.2': value(html.slice(0, input.maxBodyValueBytes),
                htmlTruncated || html.length > input.maxBodyValueBytes) } : {}) },
          } : input.fetchTextBodyValues ? { textBody: [plainPart], ...(input.fetchHTMLBodyValues ? { htmlBody: [plainPart] } : {}),
            bodyValues: { '1.1': value(mode === 'empty' ? '  ' : 'SYNTHETIC_PRIVATE_BODY', mode === 'truncated' && id === 'M6') } } : {}),
        })),
      });
      case 'Email/set': {
        writes++;
        assert.equal(input.ifInState, state);
        if (mode === 'stale') return Response.json({ methodResponses: [['error', { type: 'stateMismatch', description: 'SYNTHETIC_PRIVATE_SERVER_ERROR' }, tag]] });
        if (mode === 'rejected') return reply({ notUpdated: { [emailId]: { type: 'forbidden', description: 'SYNTHETIC_PRIVATE_SERVER_ERROR' } } });
        const patch = standingAction === 'trash'
          ? { 'mailboxIds/inbox': null, 'mailboxIds/work': null, 'mailboxIds/trash': true }
          : onlyCustom ? { 'mailboxIds/work': null, 'mailboxIds/archive': true }
            : { 'mailboxIds/inbox': null, ...(onlyInbox ? { 'mailboxIds/archive': true } : {}) };
        assert.deepEqual(input.update, { [emailId]: patch });
        assert.equal(input.destroy, undefined);
        dispatched = true;
        if (mode !== 'unchanged') for (const [key, value] of Object.entries(patch)) {
          const id = key.slice('mailboxIds/'.length);
          if (value === null) delete mailboxIds[id];
          else mailboxIds[id] = value;
        }
        if (mode === 'keyword_changed') keywords.$seen = true;
        if (mode === 'label_changed') mailboxIds = { archive: true };
        if (mode === 'sibling') threadIds.push('Mnew');
        state += '-changed';
        if (mode === 'ambiguous_ack') return reply({ updated: { [emailId]: null }, notUpdated: { [emailId]: { type: 'forbidden' } } });
        if (mode !== 'ordinary') throw Error('SYNTHETIC_PRIVATE_SERVER_ERROR');
        return reply({ updated: { [emailId]: null } });
      }
      default: throw new Error('Unexpected JMAP method');
    }
  });
  const call = (method, input, context = caller) => host.harness.behavior.callRpc(method, input, context);
  return { call, log, calls, bodyBatches, htmlReads, startChurn() { churn = true; }, get writes() { return writes; }, get readbacks() { return readbacks; },
    move(box = 'work') { mailboxIds = { [box]: true }; },
    updateConversation() { threadIds = [...threadIds, 'Mnew']; },
    longConversation() { threadIds = [emailId, 'M2', 'M3', 'M4', 'M5', 'M6']; },
    setMembers(ids) { threadIds = ids; },
    mode: value => { mode = value; }, close: () => host.harness.lifecycle.dispose() };
}

function archivePlan({ accountId, emailId, mailboxIds, identity, version }) {
  return { accountId, emailId, mailboxIds, identity, removeMailboxIds: ['inbox'], threadVersion: version };
}

function htmlMime(markup) {
  const body = Buffer.from(markup).toString('base64').match(/.{1,76}/g)?.join('\r\n');
  return ['From: sender@example.test', 'To: recipient@example.test', 'Subject: Synthetic bulletin', 'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', body].join('\r\n');
}

const htmlBulletin = '<head><style>' + 'x'.repeat(26 * 1024) + '</style></head>' +
  '<div style="display: none">SYNTHETIC_PRIVATE_HIDDEN</div><template>SYNTHETIC_PRIVATE_TEMPLATE</template>' +
  '<script>SYNTHETIC_PRIVATE_SCRIPT</script><img src="https://example.test/pixel" onerror="neverRun()">' +
  '<p>Volunteer <strong>rota</strong> &amp; dates</p><p><a href="https://example.test/private">Read the notice</a></p>';

test('HTML-only and multipart alternatives produce verified evidence through the Fastmail RPC', async () => {
  for (const plain of [undefined, { text: 'Preferred plain text' }, { text: ' \u200B ' },
    { text: 'SYNTHETIC_PRIVATE_BROKEN', encodingProblem: true }, { text: 'Partial plain', truncated: true }]) {
    const f = await fixture({ mime: htmlMime(htmlBulletin), plain });
    try {
      f.longConversation();
      const result = await f.call('inboxZeroEvidence', { accountId, emailId, standing: true });
      const prefersPlain = plain?.text === 'Preferred plain text';
      assert.deepEqual(result.coverage, { total: 6, incomplete: false });
      const original = result.messages.find(message => message.id === emailId);
      assert.equal(original.text, prefersPlain ? plain.text : 'Volunteer rota & dates\nRead the notice');
      assert.equal(original.partial, undefined);
      assert.deepEqual(f.htmlReads, prefersPlain ? [] : [emailId]);
      assert.equal(f.writes, 0);
    } finally { await f.close(); }
  }
});

test('HTML evidence bounds excerpts and reports an unreadable body without leaking contents', async () => {
  for (const [html, reason] of [
    ['<p>Opening paragraph</p><!--' + 'x'.repeat(140 * 1024), undefined],
    ['<p>' + 'x'.repeat(14_000) + '</p>', undefined],
    ['<script>SYNTHETIC_PRIVATE_SCRIPT</script>', 'no_visible_html'],
    ['<!--' + 'x'.repeat(140 * 1024), 'incomplete_html'],
  ]) {
    const f = await fixture({ mime: htmlMime(html) });
    try {
      const result = await f.call('inboxZeroEvidence', { accountId, emailId, reportEmpty: true });
      assert.deepEqual(result.coverage, { total: 1, incomplete: true });
      assert.equal(result.bodyUnavailable, reason);
      if (reason) assert.deepEqual(result.messages, []);
      else {
        assert.equal(result.messages[0].partial, true);
        assert.equal(result.messages[0].text, html.startsWith('<p>Opening') ? 'Opening paragraph' : 'x'.repeat(12_000));
        assert.match(f.log.join('\n'), /incomplete_body/);
      }
      assert.doesNotMatch(f.log.join('\n'), /SYNTHETIC_PRIVATE_/);
    } finally { await f.close(); }
  }
});

test('an exact HTML fallback rejects a changed blob or conversation', async () => {
  for (const changeOnHtml of ['blob', 'conversation']) {
    const f = await fixture({ mime: htmlMime(htmlBulletin), changeOnHtml });
    try {
      await assert.rejects(f.call('inboxZeroEvidence', { accountId, emailId, reportEmpty: true }), /evidence is unavailable/);
      assert.deepEqual(f.htmlReads, [emailId]);
      assert.match(f.log.join('\n'), /state_changed|invalid_evidence/);
    } finally { await f.close(); }
  }
});

test('exact archive preview and conversation body reads tolerate unrelated account churn', async () => {
  const f = await fixture({ onlyInbox: true, mime: htmlMime(htmlBulletin) });
  try {
    const input = { accountId, emailId };
    const before = await f.call('readMailConversation', input);
    f.startChurn();
    f.calls.length = 0;
    const preview = await f.call('previewArchive', { ...input, mailboxId: 'inbox' });
    assert.deepEqual(f.calls, [['Email/get', [emailId]], ['Mailbox/get', undefined]]);
    assert.deepEqual(preview, { ...input, identity: before.identity, conversationId: 'Tfixture',
      mailboxIds: ['inbox'], before: ['Inbox'], after: ['Localized Archive'], removed: 'Inbox' });
    assert.deepEqual(await f.call('readMailConversation', input), before);
    const body = await f.call('readMailEvidence', input);
    assert.equal(body.version, before.version);
    assert.ok(body.messages[0].text.length > 0);
    assert.deepEqual(f.htmlReads, [emailId]);
    assert.equal(f.writes, 0);
    await assert.rejects(f.call('previewArchive', { ...input, emailId: 'Mmissing', mailboxId: 'inbox' }), /unavailable/);
    await assert.rejects(f.call('previewArchive', { ...input, accountId: 'u99999999', mailboxId: 'inbox' }), /unavailable/);
    f.move();
    await assert.rejects(f.call('previewArchive', { ...input, mailboxId: 'inbox' }), /unavailable/);
    assert.equal(f.writes, 0);
  } finally { await f.close(); }
});

test('conversation reads cap recovery and report continued changes without writing', async () => {
  const f = await fixture();
  try {
    f.mode('unstable');
    await assert.rejects(f.call('readMailConversation', { accountId, emailId }), /kept changing/);
    assert.equal(f.calls.filter(([method]) => method === 'Thread/get').length, 6);
    assert.equal(f.writes, 0);
    assert.deepEqual(f.log, ['Fastmail mail_conversation read_unstable']);
  } finally { await f.close(); }
});

test('conversation proof covers all members even when the rows read for different anchors are capped', async () => {
  const f = await fixture();
  try {
    const memberIds = [emailId, ...Array.from({ length: 101 }, (_, index) => 'M' + index)];
    f.setMembers(memberIds);
    const oldest = await f.call('readMailConversation', { accountId, emailId });
    const newest = await f.call('readMailConversation', { accountId, emailId: memberIds.at(-1) });
    assert.deepEqual(oldest.memberIds, memberIds);
    assert.equal(oldest.version, newest.version);
    f.setMembers(memberIds.slice(1));
    assert.equal(await f.call('archive', archivePlan(newest)), 'changed');
    assert.equal(f.writes, 0);
  } finally { await f.close(); }
});

test('the JMAP transport cap preserves complete messages when a body batch exceeds it', async () => {
  const f = await fixture({ mime: htmlMime(htmlBulletin), oversizeBatch: true });
  try {
    f.longConversation();
    const result = await f.call('inboxZeroEvidence', { accountId, emailId });
    assert.deepEqual(result.coverage, { total: 6, incomplete: false });
    assert.deepEqual(f.htmlReads, [emailId]);
    assert.deepEqual(f.bodyBatches, [5, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(f.log, ['Fastmail inbox_zero_evidence response_limit']);
  } finally { await f.close(); }
});

test('review mail is caller checked, scoped in newest order and cites exact personal account evidence', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.call('inboxZeroFolders', null, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    const { folders } = await f.call('inboxZeroFolders', null);
    assert.deepEqual(folders.map(folder => folder.path), ['Inbox', 'Paperwork']);
    assert.deepEqual(await f.call('inboxZeroQueue', { accountId, mailboxId: 'work', order: 'newest', offset: 0 }), { ids: [emailId] });
    assert.deepEqual(await f.call('inboxZeroQueue', { accountId, mailboxId: 'work', order: 'newest', offset: 0, includeConversations: true }), {
      ids: [emailId], conversations: [{ emailId, conversationId: 'Tfixture', subject: 'Synthetic bulletin' }],
    });
    const read = await f.call('inboxZeroEvidence', { accountId, emailId });
    assert.equal(read.messages[0].url, 'https://app.fastmail.com/mail/Archive/Tfixture.Mfixture?u=10203040');
    f.longConversation();
    const long = await f.call('inboxZeroEvidence', { accountId, emailId });
    assert.deepEqual(long.coverage, { total: 6, incomplete: false });
    assert.equal(long.messages.length, 6);
    assert.deepEqual(f.bodyBatches, [1, 5, 1]);
    assert.notEqual(long.version, read.version);
    f.mode('truncated');
    const partial = await f.call('inboxZeroEvidence', { accountId, emailId });
    assert.deepEqual(partial.coverage, { total: 6, incomplete: true });
    assert.equal(partial.messages.some(row => row.id === 'M6'), false);
    assert.match(f.log.join('\n'), /inbox_zero_evidence incomplete_body/);
    assert.doesNotMatch(f.log.join('\n'), /SYNTHETIC_PRIVATE_/);
    const original = await f.call('inboxZeroOriginal', { accountId, emailId });
    assert.equal(original.original.url, read.messages[0].url);
    assert.equal(original.original.text, undefined);
    const earlier = await f.call('readEmailPermalink', { accountId, emailId: 'M2' });
    assert.equal(earlier.status, 'verified');
    assert.equal(earlier.emailId, 'M2');
    assert.equal(earlier.conversationId, 'Tfixture');
    assert.equal(earlier.url, 'https://app.fastmail.com/mail/Archive/Tfixture.M2?u=10203040');
    assert.deepEqual(await f.call('readEmailPermalink', { accountId: 'u00000001', emailId: 'M2' }), { status: 'unavailable' });
    assert.equal(f.writes, 0);
  } finally { await f.close(); }
});

test('empty readable evidence reaches the opted-in Review caller, and legacy callers still fail closed', async () => {
  const f = await fixture();
  try {
    f.mode('empty');
    const result = await f.call('inboxZeroEvidence', { accountId, emailId, reportEmpty: true });
    assert.deepEqual(result.messages, []);
    assert.deepEqual(result.coverage, { total: 1, incomplete: true });
    assert.equal(result.bodyUnavailable, 'no_readable_body');
    assert.deepEqual(f.log, []);
    await assert.rejects(f.call('inboxZeroEvidence', { accountId, emailId }), /evidence is unavailable/);
    assert.deepEqual(f.log, ['Fastmail inbox_zero_evidence no_readable_body']);
  } finally { await f.close(); }
});

test('conditional archive leaves external moves and new conversation evidence alone, and verifies an applied transport loss', async () => {
  const f = await fixture();
  try {
    const get = () => f.call('inboxZeroSourceState', { accountId, emailId });
    const previous = await get();
    f.updateConversation();
    assert.equal(await f.call('archive', archivePlan(previous)), 'changed');
    assert.equal(f.writes, 0);
    const current = archivePlan(await get());
    f.mode('stale');
    assert.equal(await f.call('archive', current), 'retryable');
    assert.equal(f.writes, 2, 'only a definite stateMismatch retries the conditional write');
    f.mode('uncertain');
    assert.equal(await f.call('archive', current), 'confirmed');
    assert.deepEqual((await get()).mailboxIds, ['work']);
    assert.equal(await f.call('archive', { ...current, reconcile: true }), 'confirmed');
    assert.equal(await f.call('archive', current), 'skipped');
    assert.equal(f.writes, 3);
    assert.match(f.log.join('\n'), /archive_write transport/);
    assert.doesNotMatch(f.log.join('\n'), /SYNTHETIC_PRIVATE_/);
  } finally { await f.close(); }
});

test('folder counts use exact names, system roles and read rights while preserving zero and missing values', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.call('inboxZeroCounts', null, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    assert.deepEqual(await f.call('inboxZeroCounts', null), { accountId,
      counts: { Screener: 11, Inbox: 21, Feed: 0, Paperwork: null, Archive: 153, Trash: null } });
    assert.equal(f.writes, 0);
  } finally { await f.close(); }
});

test('archive is caller-independent and an exact acknowledgement confirms the system Archive fallback', async () => {
  const f = await fixture({ onlyInbox: true });
  try {
    const read = () => f.call('inboxZeroOriginal', { accountId, emailId });
    const { original: _, ...before } = await read();
    const plan = { ...archivePlan(before), threadVersion: undefined };
    const client = { experimental_caller: { kind: 'client' } };
    assert.equal(await f.call('archive', { ...plan, archiveIfEmpty: false }, client), 'permanent');
    assert.equal(await f.call('archive', { ...plan, accountId: 'other' }, client), 'permanent');
    assert.equal(f.writes, 0);
    assert.equal(await f.call('archive', plan, client), 'confirmed');
    assert.equal(f.readbacks, 0);
    assert.deepEqual((await read()).mailboxIds, ['archive']);
    assert.equal(await f.call('archive', { ...plan, reconcile: true }, client), 'confirmed');
    assert.equal(f.writes, 1);
  } finally { await f.close(); }
});

for (const [mode, outcome, reads, diagnostic] of [
  ['delayed', 'confirmed', 2],
  ['sibling', 'confirmed', 1],
  ['ambiguous_ack', 'confirmed', 1, 'archive_write invalid_response'],
  ['unavailable', 'uncertain', 3, 'archive_readback http_status=503'],
  ['unchanged', 'uncertain', 3, 'archive_readback source_membership_remains'],
  ['label_changed', 'uncertain', 3, 'archive_readback mailbox_membership_changed'],
  ['keyword_changed', 'uncertain', 3, 'archive_readback keywords_changed'],
  ['changed_identity', 'uncertain', 1, 'archive_readback identity_mismatch'],
  ['rejected', 'permanent', 0, 'archive_write provider_refusal'],
]) test('archive checks ' + mode + ' without replaying the write', async () => {
  const f = await fixture();
  try {
    const plan = archivePlan(await f.call('inboxZeroSourceState', { accountId, emailId }));
    f.mode(mode);
    assert.equal(await f.call('archive', plan), outcome);
    assert.equal(f.readbacks, reads);
    assert.equal(f.writes, 1);
    if (diagnostic) assert.ok(f.log.includes('Fastmail ' + diagnostic));
    assert.doesNotMatch(f.log.join('\n'), /SYNTHETIC_PRIVATE_/);
  } finally { await f.close(); }
});

test('standing screening includes exact To and file names and a changed thread prevents dispatch', async () => {
  const f = await fixture();
  try {
    const metadata = await f.call('inboxZeroStandingMetadata', { accountId, emailId });
    assert.equal(f.bodyBatches.length, 0);
    const read = await f.call('inboxZeroEvidence', { accountId, emailId, standing: true });
    assert.deepEqual(metadata.standingMetadata, read.standingMetadata);
    assert.deepEqual(read.standingMetadata, { to: [{ email: 'recipient@example.test' }], attachments: [{ name: 'Synthetic.PDF' }] });
    const plan = await f.call('inboxZeroStandingSource', { accountId, emailId, paths: ['Inbox'] });
    const input = { ...archivePlan(plan), threadVersion: read.version };
    f.updateConversation();
    assert.equal(await f.call('archive', input), 'changed');
    assert.equal(f.writes, 0);
    const fresh = await f.call('inboxZeroEvidence', { accountId, emailId, standing: true });
    assert.equal(await f.call('archive', { ...input, threadVersion: fresh.version }), 'confirmed');
    assert.equal(f.writes, 1);
  } finally { await f.close(); }
});

test('standing archive files the last custom membership in system Archive and verifies the write', async () => {
  const f = await fixture({ onlyCustom: true, standingAction: 'archive' });
  try {
    const read = () => f.call('inboxZeroSourceState', { accountId, emailId });
    const source = await f.call('inboxZeroStandingSource', { accountId, emailId, paths: ['Paperwork'] });
    assert.deepEqual(source.expectedMailboxIds, ['work']);
    const input = { ...archivePlan(await read()), removeMailboxIds: source.expectedMailboxIds, action: 'archive' };
    assert.equal(await f.call('inboxZeroStandingMove', input), 'confirmed');
    assert.equal(f.readbacks, 1);
    assert.deepEqual((await read()).mailboxIds, ['archive']);
    assert.equal(f.writes, 1);
  } finally { await f.close(); }
});

for (const [mode, expected, writes] of [
  ['ordinary', 'confirmed', 1], ['rejected', 'permanent', 1],
  ['unavailable', 'uncertain', 1], ['already_moved', 'skipped', 0],
]) test('standing Trash handles ' + mode + ' for the exact message', async () => {
  const f = await fixture({ standingAction: 'trash' });
  try {
    const read = () => f.call('inboxZeroSourceState', { accountId, emailId });
    const input = { ...archivePlan(await read()), removeMailboxIds: ['work'], action: 'trash' };
    await assert.rejects(f.call('inboxZeroStandingMove', input, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    if (mode === 'already_moved') f.move('trash');
    else f.mode(mode);
    assert.equal(await f.call('inboxZeroStandingMove', input), expected);
    if (mode === 'unavailable') {
      assert.equal(f.readbacks, 3);
      assert.ok(f.log.includes('Fastmail trash_readback http_status=503'));
      f.mode('ordinary');
      assert.equal(await f.call('inboxZeroStandingMove', { ...input, reconcile: true }), 'confirmed');
    }
    if (mode === 'rejected') assert.ok(f.log.includes('Fastmail trash_write provider_refusal'));
    if (mode === 'ordinary') assert.equal(f.readbacks, 1);
    assert.deepEqual((await read()).mailboxIds, mode === 'rejected' ? ['inbox', 'work'] : ['trash']);
    assert.equal(f.writes, writes);
    assert.doesNotMatch(f.log.join('\n'), /SYNTHETIC_PRIVATE_/);
  } finally { await f.close(); }
});

// Apple Mail forwards split the text around each inline image. The PDF is an attachment, not a body part.
const appleForward = [
  ['1', 'text/plain', 'Begin forwarded message:\n\nFrom: Robin Example <robin@example.test>\nSubject: Allotment rota'],
  ['2', 'image/png'], ['3', 'text/plain', 'Hi all, the spring rota is attached.'],
  ['4', 'image/jpeg'], ['5', 'text/plain', 'Please pick two Saturdays by Friday.'],
  ['6', 'image/png'], ['7', 'text/plain', 'Thanks,'], ['8', 'image/png'], ['9', 'text/plain', 'Robin'],
  ['10', 'image/gif'], ['11', 'text/plain', 'Allotment society'], ['12', 'image/png'], ['13', 'text/plain', 'Plot 14'],
];

test('an Apple Mail forward with inline images between text parts gives standing rules its full text', async () => {
  const f = await fixture({ parts: appleForward });
  try {
    const result = await f.call('inboxZeroEvidence', { accountId, emailId, standing: true, reportEmpty: true });
    assert.equal(result.bodyUnavailable, undefined);
    assert.deepEqual(result.coverage, { total: 1, incomplete: false });
    const [message] = result.messages;
    assert.equal(message.partial, undefined);
    assert.equal(message.text, appleForward.flatMap(([, type, text]) => type === 'text/plain' ? [text] : []).join('\n\n'));
    assert.doesNotMatch(f.log.join('\n'), /Robin|allotment/i);
  } finally { await f.close(); }
});

test('a body beyond the part bound is reported with its reason instead of being dropped', async () => {
  const parts = Array.from({ length: 501 }, (_, i) => [String(i + 1), i % 2 ? 'image/png' : 'text/plain', i % 2 ? undefined : 'Line ' + i]);
  const f = await fixture({ parts });
  try {
    const result = await f.call('inboxZeroEvidence', { accountId, emailId, reportEmpty: true });
    assert.deepEqual(result.messages, []);
    assert.equal(result.bodyUnavailable, 'body_parts_limit');
  } finally { await f.close(); }
});

test('Review search is account-wide, ties pages to query state, and reports only safe failures', async t => {
  const host = createFakePluginHost({ pluginId: 'fastmail', settings: { jmapApiToken: token } });
  t.after(() => host.harness.lifecycle.dispose());
  const filter = { text: 'Synthetic workshop', from: 'supplier@example.test' };
  const data = Array.from({ length: 27 }, (_, index) => ({
    id: 'M' + index, threadId: 'T' + index, subject: 'Workshop', from: [{ email: 'supplier@example.test' }],
    receivedAt: '2026-11-29T10:00:00Z', mailboxIds: { [index === 0 ? 'sent' : index === 25 ? 'archive' : 'inbox']: true },
  }));
  let queryState = 'initial', fail = false;
  const logs = [];
  host.bb.log.warn = (...parts) => logs.push(parts.join(' '));
  await plugin(host.bb, undefined, async (url, init) => {
    if (url.endsWith('/session')) return Response.json({
      apiUrl: 'https://api.fastmail.com/jmap/api/', primaryAccounts: { [capability]: accountId },
      accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
    });
    const [[method, input, tag]] = JSON.parse(init.body).methodCalls;
    assert.equal(input.accountId, accountId);
    const reply = result => Response.json({ methodResponses: [[method, { accountId, ...result }, tag]] });
    if (method === 'Mailbox/get') return reply({ list: ['inbox', 'sent', 'archive'].map(role => ({
      id: role, role, name: role, parentId: null, myRights: { mayReadItems: true },
    })) });
    if (method === 'Email/query') {
      assert.deepEqual(input.filter, filter);
      if (fail) throw new Error('PRIVATE_QUERY_BODY', { cause: token });
      const position = input.position ?? 0;
      return reply({ queryState, position, total: data.length, ids: data.slice(position, position + input.limit).map(row => row.id) });
    }
    assert.equal(method, 'Email/get');
    return reply({ list: data.filter(row => input.ids.includes(row.id)), notFound: [] });
  });
  const search = (overrides, context = caller) => host.harness.behavior.callRpc('searchReviewMail',
    { accountId, mailboxId: 'inbox', filter, ...overrides }, context);
  const first = await search();
  assert.equal(first.rows.length, 25);
  assert.deepEqual(first.rows[0].roles, ['sent']);
  assert.equal(first.rows[0].inFolder, false);
  const next = await search({ cursor: first.next });
  assert.deepEqual(next.rows.map(row => [row.emailId, row.roles, row.inFolder]), [
    ['M25', ['archive'], false], ['M26', ['inbox'], true],
  ]);
  assert.equal(next.next, null);
  queryState = 'changed';
  assert.deepEqual(await search({ cursor: first.next }), { status: 'changed' });
  await assert.rejects(search({ accountId: 'u999' }));
  await assert.rejects(search({}, { experimental_caller: { kind: 'plugin', pluginId: 'unrelated' } }));
  fail = true;
  await assert.rejects(search());
  assert.match(logs.join('\n'), /review_search/);
  assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PRIVATE_TOKEN|PRIVATE_QUERY_BODY|supplier@example.test/);
});
