import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startupCleanup } from '../startup-cleanup.ts';

const rulePath = 'Rules/Pitches.md';
const config = { vaultId: 'synthetic', rulesFolder: 'Rules', logFolder: 'Journal' };
const target = { accountId: 'account', mailboxId: 'inbox', folder: 'Inbox', inbox: true,
  projectId: 'personal', rows: [{ emailId: 'Mpitch', conversationId: 'Tpitch', subject: 'Generic service pitch' }] };
const scope = { accountId: target.accountId, emailId: 'Mpitch', mailboxIds: ['inbox'] };
const hash = 'a'.repeat(64);
const text = '## When it matches\nUnsolicited generic service pitch.\n## What to do\nArchive the message.';
const rule = { text, hash, headings: ['When it matches', 'What to do'].map(title => ({ title, depth: 2, start: text.indexOf('## ' + title), end: 0 })),
  properties: { 'inbox-zero-rule': true, 'rule-id': 'pitches', mode: 'preview', action: 'archive', 'match-mailboxes': ['Inbox'],
    'match-to': 'owner@example.test', 'match-attachment-extension': 'pdf' } };

function fixture({ save = 'saved_locally_pending_sync', archive = 'confirmed', prior = '', malformed = false,
  changed = false, recipients = [{ email: 'OWNER@example.test' }], attachments = [{ name: 'Pitch.PDF' }],
  recovered, membership } = {}) {
  const events = [];
  const logs = [];
  let mailReads = 0;
  let journal = prior;
  const cleanup = startupCleanup({
    config: async () => config,
    notes: async (method, input, schema) => {
      if (method === 'vaultInventory') return schema.parse({ folders: ['Rules'], incomplete: false,
        notes: [{ path: rulePath, malformed, properties: rule.properties }] });
      if (method === 'listChildren') return schema.parse({ incomplete: false, entries: [{ name: '2026-12-04 Inbox Zero.md', kind: 'markdown' }] });
      if (method === 'inboxZeroReadNote') return schema.parse(input.path === rulePath ? rule :
        { text: journal, hash, properties: {}, headings: [] });
      if (method === 'noteEvidence') return schema.parse({ receipt: null });
      assert.equal(method, 'inboxZeroAppendDecision');
      events.push(input.text.includes('execution pending') ? 'pending' : 'outcome');
      if (save === 'saved_locally_pending_sync') journal += '\n' + input.text;
      return schema.parse({ operationId: input.operationId, outcome: save });
    },
    mail: async (method, input, schema) => {
      if (method === 'inboxZeroReviewMetadata') {
        assert.deepEqual(input, { accountId: target.accountId, mailboxId: target.mailboxId, emailIds: ['Mpitch'], skim: true });
        return schema.parse({ rows: [membership] });
      }
      const metadataOnly = method === 'inboxZeroStandingMetadata';
      events.push(metadataOnly ? 'metadata' : 'mail');
      assert.ok(metadataOnly || method === 'inboxZeroEvidence');
      assert.equal(input.accountId, target.accountId);
      return schema.parse({ ...scope, identity: hash, version: !metadataOnly && ++mailReads > 1 && changed ? 'b'.repeat(64) : hash,
        standingMetadata: { to: recipients, attachments },
        sender: 'sales@example.test', messages: [{ id: scope.emailId, text: 'Generic marketing pitch', subject: 'Pitch',
          receivedAt: '2026-12-04T12:00:00Z', url: 'https://app.fastmail.com/mail/synthetic' }], coverage: { incomplete: false } });
    },
    screen: async (_target, _config, candidates) => {
      assert.equal(candidates[0].rules[0].id, 'pitches');
      events.push('screen');
      return [{ emailId: scope.emailId, kind: 'archive', ruleId: 'pitches' }];
    },
    apply: async (_target, _candidate, input) => {
      assert.deepEqual(input.paths, ['Inbox']);
      assert.match(journal, new RegExp(input.operationId + '` · execution pending'));
      events.push('archive');
      return { status: archive };
    },
    recover: async () => recovered,
    serialize: work => work(),
    diagnose: (...fields) => logs.push(fields),
  });
  const signal = new AbortController().signal;
  return { events, logs, async run() {
    const loaded = await cleanup.load(target, signal);
    const progress = [];
    await cleanup.screen(target, loaded, signal, 0, (change, archived) => progress.push({ ...change, archived }));
    return progress;
  } };
}

test('interactive preview rule applies only after confirmed pending save and a fresh exact read', async () => {
  const f = fixture({ prior: '- Mpitch · preview only' });
  assert.deepEqual((await f.run()).flatMap(step => step.archived ?? []), [
    { emailId: 'Mpitch', subject: 'Pitch', ruleTitle: 'Pitches' },
  ]);
  assert.deepEqual(f.events, ['metadata', 'mail', 'screen', 'pending', 'mail', 'archive', 'outcome']);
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
  const recovered = { status: 'confirmed', operationId, journal: { vaultId: 'synthetic', path: 'Journal/2026-12-04 Inbox Zero.md' } };
  const membership = { emailId: 'Mpitch', conversationId: 'Tpitch', inFolder: false };
  for (const skim of [{ subject: 'Recovered pitch' }, undefined]) {
    const f = fixture({ prior, recovered, membership: { ...membership, skim } });
    assert.deepEqual((await f.run()).flatMap(step => step.archived ?? []),
      [{ emailId: 'Mpitch', subject: skim?.subject ?? '' }]);
    assert.deepEqual(f.events, ['outcome']);
  }
  const f = fixture({ prior, recovered, membership: { ...membership, inFolder: true } });
  const progress = await f.run();
  assert.ok(progress.every(step => !step.archived));
  assert.equal(progress.at(-1).blocked, 1);
});
