import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screening, startupCleanup } from '../startup-cleanup.ts';
import { reviewDiagnostics } from '../review-diagnostics.ts';

const rulePath = 'Rules/Pitches.md';
const config = { vaultId: 'synthetic', rulesFolder: 'Rules', logFolder: 'Journal' };
const target = { accountId: 'account', mailboxId: 'inbox', folder: 'Inbox', inbox: true,
  sessionId: '91eae2eb-bf61-41a0-87ee-393756281317',
  projectId: 'personal', rows: [{ emailId: 'Mpitch', conversationId: 'Tpitch', subject: 'Generic service pitch' }] };
const scope = { accountId: target.accountId, emailId: 'Mpitch', mailboxIds: ['inbox'] };
const hash = 'a'.repeat(64);
const text = '## When it matches\nUnsolicited generic service pitch.\n## What to do\nArchive the message.';
const rule = { text, hash, headings: ['When it matches', 'What to do'].map(title => ({ title, depth: 2, start: text.indexOf('## ' + title), end: 0 })),
  properties: { 'inbox-zero-rule': true, 'rule-id': 'pitches', mode: 'preview', action: 'archive', 'match-mailboxes': ['Inbox'],
    'match-to': 'owner@example.test', 'match-attachment-extension': 'pdf' } };

function fixture({ save = 'saved_locally_pending_sync', archive = 'confirmed', prior = '', malformed = false, custom = false,
  action = 'archive', mode = 'apply',
  changed = false, recipients = [{ email: 'OWNER@example.test' }], attachments = [{ name: 'Pitch.PDF' }],
  recovered, membership, mailboxes = [custom ? 'screener' : 'inbox'], empty = false, partial = false, failure, decisions, outcomeSave = save } = {}) {
  const review = custom ? { ...target, mailboxId: 'screener', folder: 'Inbox/Screener', inbox: false } : target;
  const ruleNote = { ...rule, properties: { ...rule.properties, action, mode, 'match-mailboxes': [review.folder] } };
  const events = [];
  const logs = [];
  let mailReads = 0;
  let journal = prior;
  const cleanup = startupCleanup({
    config: async () => config,
    notes: async (method, input, schema) => {
      if (method === 'vaultInventory') return schema.parse({ folders: ['Rules'], incomplete: false,
        notes: [{ path: rulePath, malformed, properties: ruleNote.properties }] });
      if (method === 'listChildren') return schema.parse({ incomplete: false, entries: [{ name: '2026-12-04 Inbox Zero.md', kind: 'markdown' }] });
      if (method === 'inboxZeroReadNote') return schema.parse(input.path === rulePath ? ruleNote :
        { text: journal, hash, properties: {}, headings: [] });
      if (method === 'noteEvidence') return schema.parse({ receipt: null });
      assert.equal(method, 'inboxZeroAppendDecision');
      const pending = input.text.includes('execution pending');
      events.push(pending ? 'pending' : 'outcome');
      const outcome = pending ? save : outcomeSave;
      if (outcome === 'saved_locally_pending_sync') journal += '\n' + input.text;
      return schema.parse({ operationId: input.operationId, outcome });
    },
    mail: async (method, input, schema) => {
      if (method === 'inboxZeroReviewMetadata') {
        assert.deepEqual(input, { accountId: target.accountId, mailboxId: target.mailboxId, emailIds: ['Mpitch'], skim: true });
        return schema.parse({ rows: [membership] });
      }
      const metadataOnly = method === 'inboxZeroStandingMetadata';
      events.push(metadataOnly ? 'metadata' : 'mail');
      if (failure === method) throw new Error('SYNTHETIC_PRIVATE_RPC_PAYLOAD');
      assert.ok(metadataOnly || method === 'inboxZeroEvidence');
      assert.equal(input.accountId, target.accountId);
      return schema.parse({ ...scope, mailboxIds: mailboxes, identity: hash, version: !metadataOnly && ++mailReads > 1 && changed ? 'b'.repeat(64) : hash,
        standingMetadata: { to: recipients, attachments },
        sender: 'sales@example.test', messages: empty ? [] : [{ id: scope.emailId, text: 'Generic marketing pitch', subject: 'Pitch',
          receivedAt: '2026-12-04T12:00:00Z', url: 'https://app.fastmail.com/mail/synthetic', ...(partial ? { partial } : {}) }],
        coverage: { incomplete: empty || partial } });
    },
    screen: async (_target, _config, candidates) => {
      assert.equal(candidates[0].rules[0].id, 'pitches');
      events.push('screen');
      if (failure === 'screen') throw new Error('SYNTHETIC_PRIVATE_SCREENING_ERROR');
      return screening.parse({ requestId: target.sessionId,
        decisions: decisions ?? [{ emailId: scope.emailId, kind: action, ruleId: 'pitches' }] }).decisions;
    },
    apply: async (_target, _candidate, input) => {
      assert.deepEqual(input.paths, [review.folder]);
      assert.equal(input.action, action);
      assert.ok(journal.includes(input.operationId + '` · execution pending · ' + action + ' · mailbox'));
      events.push(action);
      return { status: archive };
    },
    recover: async () => recovered,
    serialize: work => work(),
    diagnose: reviewDiagnostics(message => logs.push(message)),
  });
  const signal = new AbortController().signal;
  return { events, logs, journal: () => journal, async run(withoutRules = false, continueOnScreenError = false) {
    const loaded = withoutRules ? null : await cleanup.load(review, signal);
    const progress = [];
    await cleanup.screen(review, loaded, signal, 0, (change, archived) => progress.push({ ...change, archived }), continueOnScreenError);
    return progress;
  } };
}

test('interactive apply rule applies only after confirmed pending save and a fresh exact read', async () => {
  const f = fixture({ prior: '- Mpitch · preview only' });
  assert.deepEqual((await f.run()).flatMap(step => step.archived ?? []), [
    { emailId: 'Mpitch', action: 'archive', subject: 'Pitch', ruleTitle: 'Pitches',
      // Done searches by sender and links to the email.
      sender: 'sales@example.test', url: 'https://app.fastmail.com/mail/synthetic' },
  ]);
  assert.deepEqual(f.events, ['metadata', 'mail', 'screen', 'pending', 'mail', 'archive', 'outcome']);
});

for (const [action, mode] of [['archive', 'apply'], ['trash', 'apply']]) {
  test('Review dispatches a confirmed Screener-only ' + action + ' under a rule in ' + mode + ' mode', async () => {
    const f = fixture({ custom: true, action, mode });
    assert.deepEqual((await f.run()).flatMap(step => step.archived ?? []), [
      { emailId: 'Mpitch', action, subject: 'Pitch', ruleTitle: 'Pitches', sender: 'sales@example.test', url: 'https://app.fastmail.com/mail/synthetic' },
    ]);
    assert.deepEqual(f.events, ['metadata', 'mail', 'screen', 'pending', 'mail', action, 'outcome']);
    assert.ok(f.journal().includes(action + ' result · confirmed'));
  });
}

for (const action of ['archive', 'trash']) {
  test('a clear preview ' + action + ' match stays available for review without a provider change', async () => {
    const f = fixture({ mode: 'preview', action });
    assert.deepEqual((await f.run()).flatMap(step => step.archived ?? []), []);
    assert.deepEqual(f.events, ['metadata', 'mail', 'screen']);
    assert.equal(f.journal(), '');
  });
}

test('Review withholds disabled trash rules and rejects a decision that changes the rule action', async () => {
  const disabled = fixture({ action: 'trash', mode: 'disabled' });
  await disabled.run();
  assert.deepEqual(disabled.events, []);
  for (const [action, kind] of [['archive', 'trash'], ['trash', 'archive']]) {
    const mismatch = fixture({ action, decisions: [{ emailId: scope.emailId, kind, ruleId: 'pitches' }] });
    assert.equal((await mismatch.run()).at(-1).blocked, 1);
    assert.deepEqual(mismatch.events, ['metadata', 'mail', 'screen']);
    assert.match(mismatch.logs[0], new RegExp('reason=' + kind + '_rule_mismatch'));
  }
});

test('rolling screening settles an unavailable evaluation for manual review with a safe diagnostic', async () => {
  const f = fixture({ failure: 'screen' });
  const [progress] = await f.run(false, true);
  assert.equal(progress.screened, 1);
  assert.equal(progress.blocked, 1);
  assert.deepEqual(f.events, ['metadata', 'mail', 'screen']);
  assert.match(f.logs[0], /stage=review_cleanup_rule_screen reason=unavailable outcome=blocked/);
  assert.doesNotMatch(f.logs[0], /SYNTHETIC_PRIVATE|Mpitch/);
});

test('standing failures log one safe, exact-message reason and preserve their outcome', async () => {
  for (const [options, stage, reason, outcome] of [
    [{ mailboxes: [] }, 'standing_metadata', 'mailbox_membership_missing', 'blocked'],
    [{ empty: true }, 'conversation_evidence', 'no_readable_body', 'blocked'],
    [{ partial: true }, 'conversation_evidence', 'incomplete_body', 'blocked'],
    [{ failure: 'inboxZeroEvidence' }, 'conversation_evidence', 'unavailable', 'blocked'],
    [{ decisions: [] }, 'rule_result', 'missing_decision', 'blocked'],
    [{ decisions: [{ emailId: scope.emailId, kind: 'archive', ruleId: 'SYNTHETIC_PRIVATE_RULE' }] }, 'rule_result', 'archive_rule_mismatch', 'blocked'],
    [{ save: 'uncertain' }, 'log_pending', 'save_unconfirmed', 'blocked'],
    [{ changed: true }, 'archive_recheck', 'message_evidence_changed', 'blocked'],
    [{ archive: 'uncertain' }, 'archive_apply', 'uncertain', 'uncertain'],
    [{ outcomeSave: 'uncertain' }, 'log_outcome', 'save_unconfirmed', 'uncertain'],
  ]) {
    const f = fixture(options);
    const progress = await f.run();
    assert.equal(progress.reduce((total, step) => total + (step[outcome] ?? 0), 0), 1);
    assert.equal(f.events.includes('archive'), outcome === 'uncertain');
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0], new RegExp('stage=review_cleanup_' + stage + ' reason=' + reason + ' outcome=' + outcome +
      ' session=' + target.sessionId + ' message=[a-f0-9]{24}$'));
    assert.doesNotMatch(f.logs[0], /SYNTHETIC_PRIVATE_|Mpitch|example\.test|Pitch/);
  }
});

test('cleanup and preparation share an opaque message value within a session', () => {
  const logs = [];
  const diagnose = reviewDiagnostics(message => logs.push(message));
  const scope = { sessionId: target.sessionId, emailId: 'PRIVATE_PROVIDER_ID', outcome: 'blocked' };
  diagnose('review_cleanup_conversation_evidence', 'no_readable_body', scope);
  diagnose('prepare_conversation_evidence', 'no_readable_body', scope);
  diagnose('prepare_conversation_evidence', 'no_readable_body', { ...scope, emailId: 'OTHER_PROVIDER_ID' });
  const values = logs.map(log => log.match(/message=([a-f0-9]{24})$/)[1]);
  assert.equal(values[0], values[1]);
  assert.notEqual(values[0], values[2]);
  assert.doesNotMatch(logs.join('\n'), /PROVIDER_ID/);
});

test('scope, missing hard-filter evidence, journal conflict, and provider uncertainty preserve eligible mail', async () => {
  for (const [options, events, count] of [
    [{ recipients: [{ email: 'different@example.test' }] }, ['metadata'], null],
    [{ attachments: [{ name: null }] }, ['metadata'], 'blocked'],
    [{ prior: '- Mpitch · execution pending' }, ['metadata', 'mail', 'screen'], 'blocked'],
    [{ save: 'uncertain' }, ['metadata', 'mail', 'screen', 'pending'], 'blocked'],
    [{ changed: true }, ['metadata', 'mail', 'screen', 'pending', 'mail', 'outcome'], 'blocked'],
    [{ archive: 'uncertain' }, ['metadata', 'mail', 'screen', 'pending', 'mail', 'archive', 'outcome'], 'uncertain'],
  ]) {
    const f = fixture(options);
    const progress = await f.run();
    assert.deepEqual(f.events, events);
    assert.ok(progress.every(step => !step.archived));
    if (count) assert.equal(progress.at(-1)[count], 1);
  }
  const malformed = fixture({ malformed: true });
  await assert.rejects(malformed.run(), /Malformed rule inventory/);
  assert.deepEqual(malformed.events, []);
});

test('recovery reports the exact archived message only after membership verification', async () => {
  const operationId = '23bab7de-6aeb-471a-b239-d0a55d848c69';
  const prior = '- Mpitch · ' + operationId + ' · execution pending';
  const recovered = { status: 'confirmed', action: 'trash', operationId, journal: { vaultId: 'synthetic', path: 'Journal/2026-12-04 Inbox Zero.md' } };
  const membership = { emailId: 'Mpitch', conversationId: 'Tpitch', inFolder: false };
  for (const [skim, withoutRules] of [[{ subject: 'Recovered pitch' }, false], [undefined, true]]) {
    const f = fixture({ prior, recovered, membership: { ...membership, skim } });
    assert.deepEqual((await f.run(withoutRules)).flatMap(step => step.archived ?? []),
      [{ emailId: 'Mpitch', action: 'trash', subject: skim?.subject ?? '' }]);
    assert.deepEqual(f.events, ['outcome']);
    assert.ok(f.journal().includes('trash result · confirmed'));
  }
  const f = fixture({ prior, recovered, membership: { ...membership, inFolder: true } });
  const progress = await f.run();
  assert.ok(progress.every(step => !step.archived));
  assert.equal(progress.at(-1).blocked, 1);
});
