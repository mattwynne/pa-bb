import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { historyInput, historyMigration, reviewHistory } from '../review-history.ts';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { decisionDeck } from '../deck.ts';
import { deckRpc, preparationCard, proposal, recheck } from '../deck-contract.ts';
import { reviewExecution } from '../review-execution.ts';
import { reviewDiagnostics } from '../review-diagnostics.ts';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reference = (kind, title) => {
  const id = (kind === 'area' ? 'Life/Areas/' : 'Life/Projects/') + title + '.md';
  return { kind, source: 'vault', id, title, href: '/plugins/gtd/' + kind + 's/' + Buffer.from(JSON.stringify(['vault', id])).toString('base64url') };
};
const area = reference('area', 'Community events');
const project = reference('project', 'Organize the Repair Café');
const create = { type: 'project', area, title: 'Find a summer venue', expectedId: 'Life/Projects/Find a summer venue.md' };
const action = { type: 'action', title: 'Confirm arrival and loading entrance', target: project, context: 'Email', due: '2026-12-12', recommended: true };
const draft = { type: 'draft', title: 'Confirm details with Nia', body: 'Hi Nia, volunteers will arrive at 9:30.' };
const scope = { accountId: 'u12345678', mailboxId: 'screener' };
const target = { ...scope, conversationId: 'T1', emailIds: ['M1'], anchorId: 'M1' };
const card = (items = [action], details = {}) => proposal.parse({
  context: 'The project note confirms the volunteers arrive at 9:30.', area, project, items,
  sender: { address: 'nia@library.example', name: 'Nia Patel' }, ...details,
});

function fixture() {
  const operations = [];
  const diagnostics = [];
  const original = (id, thread = 'T1') => ({
    id, subject: id === 'M1' ? 'Loading entrance' : 'Re: Loading entrance',
    url: 'https://app.fastmail.com/mail/Archive/' + thread + '.' + id + '?u=12345678', receivedAt: '2026-12-01T17:00:00Z',
  });
  const messages = [{ ...original('M1'), text: 'Can you confirm the arrival time and loading entrance?' }];
  const notes = new Map([[area.id, []], [project.id, []]]);
  const projects = [{ id: project.id, title: project.title, areaId: area.id }];
  const outcomes = { failCapture: false, failDraft: false, gtdOutcome: undefined, addReplyAfterDraft: false, waitAtCapture: undefined,
    contactAvailable: false, sender: 'nia@library.example' };
  const mailboxIds = ['screener'];
  const extra = {};
  const commands = new Map();
  const actionRows = new Map();
  const deliveryAttempts = [];
  const gtdReads = [];
  const call = (handlers, method, input, schema, signal) => {
    const handler = handlers[method];
    if (!handler) assert.fail(method);
    return Promise.resolve(handler(input, signal)).then(value => schema.parse(value));
  };
  const mail = async (method, input, schema) => {
    if (extra[method]) return call(extra, method, input, schema);
    const own = input.emailId === 'M1' ? messages : [{ ...original(input.emailId, 'T2'), text: 'Synthetic follow-up.' }];
    const source = { accountId: input.accountId, emailId: input.emailId, mailboxIds,
      identity: digest(input.emailId ?? null), version: digest(own) };
    let value;
    switch (method) {
      case 'inboxZeroReviewConversation':
        value = { rows: messages.filter(message => ['M1', 'Mnew'].includes(message.id))
          .map(message => ({ emailId: message.id, conversationId: 'T1', subject: message.subject })) };
        break;
      case 'readMailEvidence':
        outcomes.evidenceReads = (outcomes.evidenceReads ?? 0) + 1;
        value = { ...source, messages: own, sender: outcomes.sender, coverage: { total: own.length, incomplete: false } };
        break;
      case 'inboxZeroOriginal':
        value = { ...source, original: own[0], sender: outcomes.sender };
        break;
      case 'previewArchive':
        value = { ...source, conversationId: input.emailId === 'M2' ? 'T2' : 'T1' };
        break;
      case 'readMailConversation':
        value = { ...source, conversationId: input.emailId === 'M2' ? 'T2' : 'T1', memberIds: own.map(row => row.id) };
        break;
      case 'inboxZeroRouteState':
        value = { email: outcomes.routeSender ?? outcomes.sender, available: outcomes.contactAvailable,
          contact: outcomes.existingContact ? { name: 'Alex' } : null, groups: outcomes.groups ?? [],
          candidates: outcomes.routeCandidates ?? [{ uid: 'feed', name: 'Feed' }, { uid: 'paperwork', name: 'Paperwork' }],
          proof: digest([outcomes.sender, Boolean(outcomes.existingContact)]) };
        break;
      case 'inboxZeroRouteWrite':
        operations.push([method, input]);
        if (outcomes.contactOutcome === 'lost_reply') throw new Error('synthetic private contact details');
        value = { state: outcomes.contactOutcome ?? 'confirmed' };
        break;
      case 'inboxZeroReplySource':
        value = { source: { ...own[0], identity: source.identity, correspondent: 'nia@library.example' } };
        break;
      case 'inboxZeroReplyTrace':
        value = { drafts: [], sent: [], incomplete: false };
        break;
      case 'inboxZeroReplyDraft':
        operations.push([method, input]);
        if (outcomes.failDraft) throw new Error('synthetic secret from mail body');
        own.push({ ...original('Mdraft'), text: input.body });
        if (outcomes.addReplyAfterDraft) own.push({ ...original('Mnew'), text: 'Change of plan.' });
        value = { confirmedDraftId: 'Mdraft', outcome: 'confirmed' };
        break;
      case 'archive':
        operations.push([method, input]);
        assert.equal(input.threadVersion, source.version);
        assert.deepEqual(input.removeMailboxIds, ['screener']);
        value = outcomes.archive ?? 'confirmed';
        break;
      default: assert.fail(method);
    }
    if (input.emailId === 'M1' && outcomes.evidenceOverride) value = await outcomes.evidenceOverride(method, value);
    return schema.parse(value);
  };
  const gtd = async (method, input, schema, signal) => {
    if (extra[method]) return call(extra, method, input, schema, signal);
    const rows = notes.get(input?.target?.id ?? input?.id);
    let result;
    switch (method) {
      case 'browseInventory':
        result = { projects: { source: { id: 'vault', scope: 'Projects', obsidian: { root: 'Life' } }, projects, complete: true },
          areas: { source: { id: 'vault' }, areas: [area] } };
        break;
      case 'listContexts':
        result = { source: 'vault', names: ['Email'] };
        break;
      case 'requestProjectCreation':
        operations.push([method, input]);
        notes.set(input.projectId, []);
        projects.push({ id: input.projectId, title: input.name, areaId: input.area.id });
        commands.set(input.requestId, input);
        result = 'accepted';
        break;
      case 'listActions':
        if (!rows) throw new Error('Synthetic note is unavailable.');
        gtdReads.push(method);
        result = rows;
        break;
      case 'addAction':
      case 'changeAction': {
        deliveryAttempts.push([method, input.requestId]);
        if (commands.has(input.requestId)) {
          assert.deepEqual(input, commands.get(input.requestId));
          result = 'accepted';
          break;
        }
        operations.push([method, input]);
        await outcomes.waitAtCapture;
        if (outcomes.failCapture) { result = 'rejected'; break; }
        if (method === 'changeAction') {
          actionRows.get(input.action.addedBy).status = input.status;
        } else {
          const row = { line: rows.length + 1, text: input.text + (input.contexts?.length ? ' [[Contexts/Email]]' : ''), status: 'todo' };
          rows.push(row);
          actionRows.set(input.requestId, row);
        }
        commands.set(input.requestId, input);
        if (outcomes.loseGtdReply === method) throw new Error('synthetic private note');
        result = 'accepted';
        break;
      }
      case 'mutationOutcome':
        gtdReads.push(method);
        result = commands.has(input.requestId) ? outcomes.gtdOutcome ?? 'applied' : 'not_found';
        break;
      default: assert.fail(method);
    }
    return schema.parse(result);
  };
  const providers = { unsubscribe: (method, input, schema) => call(extra, method, input, schema),
    google: (method, input, schema) => call(extra, method, input, schema) };
  return { operations, diagnostics, outcomes, messages, notes, original, extra, commands, deliveryAttempts, gtdReads, review: reviewExecution(mail, gtd,
    (...fields) => diagnostics.push(fields), mail, gtd, providers) };
}


async function execute(f, value, types, contact = false) {
  const source = await f.review.readMail(target);
  const proof = contact ? await f.review.readContactProof(target.accountId, source) : undefined;
  const items = await f.review.prepare(target, source, value, proof);
  const selected = items.filter(item => types.includes(item.type));
  assert.equal(selected.length, types.length, 'every requested row was offered');
  assert.ok(selected.every(item => item.available), JSON.stringify(selected.map(item => item.problem)));
  return f.review.execute(target, await f.review.readMail(target), selected, new AbortController().signal);
}
const operationNames = f => f.operations.map(([method]) => method);
const alex = { name: 'Alex', address: 'alex@library.example' };

test('Review offers the exact sender as a contact row and verifies it before archive alongside GTD capture', async () => {
  for (const types of [['contact'], ['contact', 'action'], ['action']]) {
    const f = fixture();
    Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true });
    const result = await execute(f, card([action], { sender: alex }), types, true);
    assert.equal(result.result.status, 'done', result.result.sentence);
    assert.deepEqual(operationNames(f), [
      ...(types.includes('action') ? ['addAction'] : []),
      ...(types.includes('contact') ? ['inboxZeroRouteWrite'] : []),
      'archive',
    ]);
    assert.ok(result.result.items.every(item => item.status === 'done'));
    if (types.includes('contact')) {
      assert.deepEqual(f.operations.at(-2)[1], {
        accountId: target.accountId, emailId: target.anchorId, name: alex.name, expected: digest([alex.address, false]),
      });
      assert.match(result.result.sentence, /added the sender to Fastmail Contacts/i);
    }
  }
});

test('an existing contact or unavailable contacts make the contact row unavailable', async () => {
  const f = fixture();
  Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true, existingContact: true });
  const source = await f.review.readMail(target);
  const items = await f.review.prepare(target, source, card([{ type: 'contact' }]), await f.review.readContactProof(target.accountId, source));
  assert.deepEqual(items.map(({ type, available, problem }) => ({ type, available, problem })),
    [{ type: 'contact', available: false, problem: 'The sender is already a Fastmail contact.' }]);
});

test('contact uncertainty stops archive and reports each row separately', async () => {
  for (const contactOutcome of ['uncertain', 'lost_reply', 'confirmed']) {
    const f = fixture();
    Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true, contactOutcome, archive: 'changed' });
    const { result } = await execute(f, card([action], { sender: alex }), ['contact', 'action'], true);
    assert.equal(result.status, 'needs_you');
    assert.deepEqual(result.items.map(item => item.status), contactOutcome === 'confirmed' ? ['done', 'done'] : ['done', 'needs_you']);
    assert.deepEqual(operationNames(f), ['addAction', 'inboxZeroRouteWrite',
      ...(contactOutcome === 'confirmed' ? ['archive'] : [])]);
    assert.match(result.sentence, contactOutcome === 'confirmed' ? /archive could not be confirmed/ : /not archived/);
    assert.doesNotMatch(JSON.stringify(f.diagnostics), /synthetic private|alex@/i);
  }
});

test('changed contact evidence before any write re-prepares the card', async () => {
  const f = fixture();
  Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true });
  const source = await f.review.readMail(target);
  const items = await f.review.prepare(target, source, card([action]), await f.review.readContactProof(target.accountId, source));
  f.outcomes.existingContact = true;
  f.outcomes.sender = alex.address;
  const contact = items.filter(item => item.type === 'contact');
  assert.deepEqual(await f.review.execute(target, source, contact, new AbortController().signal), { changed: true });
  assert.deepEqual(f.operations, []);
  f.outcomes.routeSender = 'another@library.example';
  await assert.rejects(f.review.readContactProof(target.accountId, source), /Contact sender changed/);
});

test('known project capture verifies text, context and inline due date before archive', async () => {
  const f = fixture();
  const { result } = await execute(f, card(), ['action']);
  assert.equal(result.status, 'done');
  assert.deepEqual(operationNames(f), ['addAction', 'archive']);
  assert.deepEqual(f.notes.get(project.id), [{ line: 1, status: 'todo', text: action.title + ' 📅 2026-12-12 [[Contexts/Email]]' }]);
});

test('the action row shows verified People links and the context colour', async () => {
  const f = fixture();
  const requests = [];
  const href = '/plugins/gtd/people/' + Buffer.from(JSON.stringify(['vault', 'Life/People/Nia Example.md'])).toString('base64url');
  f.extra.listContexts = () => ({ source: 'vault', names: ['Email'], colors: { Email: '#336699' } });
  f.extra.resolvePeople = input => {
    requests.push(input);
    return { source: 'vault', complete: true, people: [{ link: 'People/Nia Example', id: 'Life/People/Nia Example.md', name: 'Nia Example', href }] };
  };
  const title = 'Send [the rota](https://example.com/rota) to [[People/Nia Example|Nia]] and [[People/Sam Unknown]]';
  const source = await f.review.readMail(target);
  const [row] = await f.review.prepare(target, source, card([{ ...action, title }]));
  assert.equal(row.available, true);
  assert.deepEqual(requests, [{ links: ['People/Nia Example', 'People/Sam Unknown'] }]);
  assert.deepEqual(row.action, { text: title + ' [[Contexts/Email]]', contextColors: { Email: '#336699' }, target: project,
    due: '2026-12-12', people: [{ link: 'People/Nia Example', name: 'Nia Example', href }] });

  f.extra.resolvePeople = () => { throw new Error('synthetic private People note'); };
  const [fallback] = await f.review.prepare(target, source, card([{ ...action, title }]));
  assert.equal(fallback.available, true, 'People resolution does not block the action');
  assert.deepEqual(fallback.action.people, []);
  assert.deepEqual(f.diagnostics, [['prepare_people', 'unavailable']]);
});

test('Area fallback, optional new project, combined destination and archive only', async () => {
  for (const types of [[], ['action'], ['project'], ['project', 'action']]) {
    const f = fixture();
    const value = card([create, { ...action, target: area }], { project: undefined });
    assert.equal((await execute(f, value, types)).result.status, 'done');
    assert.deepEqual(operationNames(f), [
      ...(types.includes('project') ? ['requestProjectCreation'] : []),
      ...(types.includes('action') ? ['addAction'] : []),
      'archive',
    ]);
    if (types.includes('action')) assert.equal(f.notes.get(types.includes('project') ? create.expectedId : area.id).length, 1);
  }
});

test('unverifiable rows are offered as unavailable instead of blocking the card', async () => {
  const f = fixture();
  const source = await f.review.readMail(target);
  const items = await f.review.prepare(target, source, card([{ ...action, context: 'Phone' }, draft,
    { ...create, title: project.title, expectedId: 'Life/Projects/' + project.title + '.md' }]));
  assert.deepEqual(items.map(item => [item.type, item.available]), [['action', false], ['draft', false], ['project', false]]);
  assert.match(items[0].problem, /context Phone/);
  assert.equal(items[1].requires, 'action');
});

test('the saved draft submits its GTD action update before archive', async () => {
  const f = fixture();
  const { result } = await execute(f, card([action, draft]), ['action', 'draft']);
  assert.equal(result.status, 'needs_you');
  assert.equal(result.archiveState, 'confirmed');
  assert.deepEqual(result.items.map(row => row.status), ['done', 'needs_you']);
  assert.equal(result.items[1].nextStep, 'Review and send the reply in Fastmail Drafts.');
  assert.deepEqual(operationNames(f), ['addAction', 'inboxZeroReplyDraft', 'changeAction', 'archive']);
  assert.equal(f.notes.get(project.id)[0].status, 'in_progress');
  assert.equal(f.operations[1][1].body, draft.body);
  assert.equal(f.operations[1][1].emailId, target.anchorId);
});

test('a rejected capture or an uncertain draft leaves the email for the owner', async () => {
  for (const failure of ['failCapture', 'failDraft', 'addReplyAfterDraft']) {
    const f = fixture();
    f.outcomes[failure] = true;
    const { result } = await execute(f, card([action, draft]), ['action', 'draft']);
    assert.equal(result.status, 'needs_you');
    assert.ok(result.items.some(item => item.status === 'needs_you'));
    assert.ok(!operationNames(f).includes('archive'));
    assert.doesNotMatch(JSON.stringify(f.diagnostics), /private note|secret|Nia|café/i);
  }
});

test('explicit GTD handoff approval can archive at acceptance, while save approval checks the exact command', async () => {
  for (const archiveAfterGtd of ['accepted', undefined]) {
    const f = fixture();
    f.outcomes.gtdOutcome = 'pending';
    f.outcomes.loseGtdReply = 'addAction';
    const original = { ...action, archiveAfterGtd };
    const outcome = await execute(f, card([original]), ['action']);
    const requestId = f.operations[0][1].requestId;
    assert.deepEqual(f.deliveryAttempts, [['addAction', requestId], ['addAction', requestId]]);
    assert.equal(f.commands.size, 1);
    assert.equal(f.notes.get(project.id).length, 1);
    assert.equal(f.gtdReads.filter(method => method === 'listActions').length, 1);
    if (archiveAfterGtd === 'accepted') {
      assert.equal(outcome.result.archiveState, 'confirmed');
      assert.deepEqual(f.gtdReads, ['listActions']);
    } else {
      assert.equal(outcome.result.archiveHeld, true);
      assert.deepEqual(outcome.archiveGtd, [{ requestId, rowId: 'i0' }]);
      assert.deepEqual(operationNames(f), ['addAction']);
    }
  }
});

test('an accepted command that later needs GTD attention holds archive without another draft or command', async t => {
  const { f, view, publish, submit, until } = await customReview(t);
  f.outcomes.gtdOutcome = 'pending';
  const { revision } = await publish([action, draft]);
  submit(revision, ['i0', 'i1']);
  await until(() => view().conversations[0]?.result?.archiveHeld);
  f.outcomes.gtdOutcome = 'needs_attention';
  await until(() => view().conversations[0]?.result?.archiveState === 'not_run');
  const row = view().conversations[0];
  assert.match(row.result.sentence, /required GTD change needs attention/);
  assert.match(row.result.items[1].sentence, /Saved in Fastmail Drafts/);
  assert.deepEqual(operationNames(f), ['addAction', 'inboxZeroReplyDraft', 'changeAction']);
});

test('cards read no message bodies: an unreadable body still gets a card with the agent excerpt', async () => {
  const f = fixture();
  f.outcomes.evidenceOverride = (method, value) => method === 'readMailEvidence'
    ? { ...value, messages: [], coverage: { total: 1, incomplete: true }, bodyUnavailable: 'body_parts_limit' } : value;
  const snapshot = await f.review.readMail(target);
  assert.equal(f.outcomes.evidenceReads, undefined, 'Review does not read the body for a card');
  assert.deepEqual(Object.keys(snapshot.mail).sort(), ['message', 'sender']);
  assert.deepEqual(Object.keys(snapshot.mail.message).sort(), ['id', 'receivedAt', 'subject', 'url']);
  const value = card([action], { excerpt: 'Can you confirm the arrival time and loading entrance?' });
  assert.equal(value.excerpt, 'Can you confirm the arrival time and loading entrance?');
  assert.equal((await f.review.prepare(target, snapshot, value))[0].available, true);
});

test('a failed source check stays in Preparing while the next conversation reaches Now', async () => {
  for (const [operation, change, stage, reason] of [
    ['previewArchive', value => ({ ...value, mailboxIds: [] }), 'archive_preview', 'mailbox_membership_missing'],
    ['previewArchive', () => { throw new Error('SYNTHETIC_PRIVATE_PROVIDER_PAYLOAD'); }, 'archive_preview', 'unavailable'],
    ['readMailConversation', value => ({ ...value, memberIds: ['Mmissing'] }), 'conversation_evidence', 'source_mismatch'],
    ['readMailConversation', () => { throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'SYNTHETIC_PRIVATE_PROVIDER_PAYLOAD' }); },
      'conversation_evidence', 'read_unstable'],
    ['inboxZeroOriginal', () => { throw new Error('SYNTHETIC_PRIVATE_PROVIDER_PAYLOAD'); }, 'original_metadata', 'unavailable'],
    ['inboxZeroOriginal', () => ({ original: 'SYNTHETIC_PRIVATE_INVALID_PAYLOAD' }), 'original_metadata', 'invalid_response'],
    ['inboxZeroOriginal', value => ({ ...value, original: { ...value.original,
      url: value.original.url.replace('T1.M1', 'T1.Mother') } }), 'original_metadata', 'conversation_link_mismatch'],
  ]) {
    const f = fixture();
    f.outcomes.evidenceOverride = async (method, value) => {
      if (operation === 'previewArchive' && reason === 'unavailable' && method === 'inboxZeroOriginal') await setImmediate();
      return method === operation ? change(value) : value;
    };
    const logs = [];
    let saved = { revision: 0, session: null };
    const spawned = [];
    const rows = [
      { conversationId: 'T1', emailId: 'M1', subject: 'Loading entrance' },
      { conversationId: 'T2', emailId: 'M2', subject: 'Venue date' },
    ];
    const deck = decisionDeck({ read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } }, {
      review: f.review, diagnose: reviewDiagnostics(message => logs.push(message)),
      folder: async () => ({ folder: 'Screener', projectId: 'personal' }),
      page: async () => ({ status: 'page', state: 'fixture', total: 2, rows }),
      conversation: async (_mailbox, _before, id) => ({ rows: rows.filter(row => row.conversationId === id) }),
      skim: async () => ({ rows: [] }),
      membership: async (_mailbox, ids) => rows.filter(row => ids.includes(row.emailId)).map(row => ({ ...row, inFolder: true })),
      find: async () => undefined, parent: async () => 'parent', reopen: async () => true,
      spawn: async (...args) => { spawned.push(args); return 'thread'; },
      matches: async () => true, state: async () => ({ busy: true, pending: [] }), send: async () => {},
      archive: async () => 'archived',
    });
    await deck.start(scope);
    for (let attempt = 0; attempt < 20 && (spawned.length === 0 || !deck.view().session.conversations.some(row => row.status === 'blocked')); attempt++) {
      await deck.wake();
      await setImmediate();
    }
    assert.deepEqual(spawned.map(args => args[2]), ['T2']);
    await deck.publish('thread', card(), { inboxReviewSession: deck.view().session.id, inboxReviewConversation: 'T2' });
    const view = deckRpc.deckRead.output.parse(deck.view()).session;
    const [blocked, ready] = view.conversations;
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.lane, 'preparing');
    assert.equal(blocked.sourceUrl, operation === 'inboxZeroOriginal' ? undefined : f.messages[0].url);
    assert.equal(blocked.threadId, undefined);
    assert.equal(saved.session.conversations[0].source, undefined);
    if (reason === 'read_unstable') {
      assert.equal(blocked.attention.reason, 'The conversation kept changing while Review was preparing the card.');
      assert.match(blocked.attention.nextStep, /Recheck preparation/);
      assert.ok(blocked.recheckKey);
    } else {
      const expected = stage === 'archive_preview' ? 'Review could not check how to archive the selected Fastmail messages.'
        : stage === 'conversation_evidence' ? 'Review could not verify which Fastmail messages belong to this conversation.'
        : 'Could not verify the original Fastmail messages.';
      assert.equal(blocked.attention.reason, expected);
      assert.match(blocked.attention.nextStep, /Recheck preparation/);
    }
    assert.equal(view.attentionCount, 1);
    assert.equal(view.current, 'T2');
    assert.equal(ready.lane, 'now');
    assert.ok(ready.card);
    assert.deepEqual(view.activity, []);
    assert.deepEqual(view.counts, { total: 2, finished: 1, automatic: 0, moved: 0, complete: true });
    assert.equal(blocked.work, undefined);
    assert.equal(blocked.result, undefined);
    assert.equal(blocked.card, undefined);
    assert.equal(saved.session.conversations[0].approvedRequestId, undefined);
    assert.deepEqual(operationNames(f), []);
    await deck.wake();
    const relevant = logs.filter(log => log.includes('stage=prepare_' + stage));
    assert.equal(relevant.length, 1, logs.join('\n'));
    assert.match(relevant[0], new RegExp('stage=prepare_' + stage + ' reason=' + reason + ' outcome=blocked session=' + view.id + ' message=[a-f0-9]{24}$'));
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PRIVATE|M1\b/);
    // Legacy blocked rows can retain an approval ID from an invalidated card.
    saved.session.conversations[0].approvedRequestId = randomUUID();
    const legacy = deck.view().session.conversations[0];
    assert.equal(legacy.lane, 'preparing');
    assert.equal(legacy.result, undefined);
    const manuallyDone = await deck.markDone({ sessionId: view.id, conversationId: 'T1', resultKey: legacy.markDoneKey });
    const resolved = manuallyDone.view.session.conversations[0];
    assert.equal(resolved.lane, 'done');
    assert.equal(resolved.attention, undefined);
    assert.equal(resolved.sourceUrl, blocked.sourceUrl);
    assert.ok(resolved.result.markedDoneAt);
    assert.deepEqual(resolved.result.items, []);
    assert.equal(resolved.result.archiveState, undefined);
    assert.deepEqual(operationNames(f), []);
    await deck.dispose();
  }
});

function blockedPreparation(t, savedRow = {}) {
  const f = fixture();
  const sessionId = randomUUID();
  const reference = { inboxReviewSession: sessionId, inboxReviewConversation: 'T1' };
  const row = { conversationId: 'T1', emailId: 'M1', subject: 'Loading entrance' };
  let saved = { revision: 0, session: {
    id: sessionId, phase: 'clear', mailbox: scope, folder: 'Screener', skill: 'screener-triage', projectId: 'personal', round: 1,
    discovery: { before: '2026-12-02T00:00:00Z', total: 1, slots: ['M1'], skimOffset: 1, skim: [] },
    cleanup: { archives: [], archived: 0, ambiguous: 0, blocked: 0, uncertain: 0 }, accepted: {},
    conversations: [{ conversationId: 'T1', emailIds: ['M1'], subject: row.subject, round: 1, status: 'blocked',
      detail: 'An earlier preparation failed.', ...savedRow }],
  } };
  const host = { threadId: savedRow.threadId, busy: false, pending: [], inFolder: true, memberReads: 0, reopened: [], bound: {} };
  const dispatched = [];
  const helps = [];
  const logs = [];
  const key = (session, conversation) => session + '/' + conversation;
  const make = () => decisionDeck({ read: () => structuredClone(saved), save: next => { saved = structuredClone(next); },
    held: () => Boolean(host.held), holder: () => host.holder }, {
    review: f.review, diagnose: reviewDiagnostics(message => logs.push(message)),
    conversation: async (_mailbox, _before, id) => ({ rows: id === 'T1' ? [row] : [] }),
    membership: async (_mailbox, ids) => {
      host.memberReads++;
      await host.waitForMembership;
      return ids.includes('M1') ? [{ ...row, inFolder: host.inFolder }] : [];
    },
    find: async (_project, session, conversation) => session === sessionId ? host.threadId : host.found?.[key(session, conversation)],
    parent: async () => 'parent',
    matches: async (id, session, conversation) => session === sessionId ? id === host.threadId && !host.bindingMismatch
      : host.bound[id] === key(session, conversation),
    reopen: async id => { host.reopened.push(id); return !host.reopenFails; }, state: async () => host,
    help: {
      find: async (_project, session, conversation) => host.helpListed && session === sessionId && conversation === 'T1' ? host.helpThreadId : undefined,
      spawn: async (project, entry, prompt, subject, parent, holder) => {
        helps.push({ project, entry, prompt, subject, parent, holder });
        host.helpThreadId = 'help-' + helps.length;
        if (host.loseHelpResponse) throw new Error('SYNTHETIC_PRIVATE_SPAWN_RESPONSE');
        host.helpListed = true;
        return host.helpThreadId;
      },
      binding: async id => host.helpListed && id === host.helpThreadId
        ? { sessionId, conversationId: 'T1', ...(helps.at(-1).holder ? { holder: helps.at(-1).holder } : {}) } : undefined,
    },
    spawn: async (_project, _session, _conversation, prompt) => {
      dispatched.push({ via: 'spawn', prompt });
      if (host.loseSpawnResponse) throw new Error('SYNTHETIC_PRIVATE_SPAWN_RESPONSE');
      host.busy = true;
      return host.threadId = 'thread';
    },
    send: async (id, prompt) => {
      assert.equal(id, host.threadId);
      dispatched.push({ via: 'send', prompt });
      host.busy = true;
    },
    page: async () => assert.fail('Recheck must not discover mail'),
    archive: async () => assert.fail('Recheck must not archive a BB conversation'),
    cleanup: { load: async () => null, screen: async () => assert.fail('Recheck must not screen standing rules') },
  });
  let deck = make();
  t.after(async () => {
    await deck.dispose();
    assert.deepEqual(operationNames(f), []);
    assert.deepEqual(saved.session.accepted, {});
    assert.equal(saved.session.conversations[0].apply, undefined);
  });
  const view = () => deckRpc.deckRead.output.parse(deck.view()).session;
  const result = () => view().conversations[0];
  const request = () => recheck.parse({ sessionId, conversationId: 'T1', recheckKey: result().recheckKey });
  const until = async (condition) => {
    for (let attempt = 0; attempt < 30 && !condition(); attempt++) {
      await deck.wake();
      await setImmediate();
    }
    assert.ok(condition(), 'Review reached the expected state');
  };
  return { deck, f, host, logs, dispatched, helps, view, result, request, until, sessionId,
    open: () => deck.openThread({ sessionId, conversationId: 'T1' }).then(value => {
      const { view: _view, ...opened } = deckRpc.deckOpenThread.output.parse(value);
      return opened;
    }),
    // A plugin reload keeps the saved review and loses what was in memory.
    async restart() { await deck.dispose(); deck = make(); },
    change(edit) { edit(saved.session.conversations[0]); },
    publish(key, threadId = host.threadId) {
      const { recheckKey, ...value } = preparationCard.parse({ ...card(), recheckKey: key });
      return deck.publish(threadId, value, reference, recheckKey);
    } };
}

test('a legacy pre-thread flag rechecks once, keeps attention until verification and reaches Now', async t => {
  const { deck, host, view, result, request, until, publish, dispatched } = blockedPreparation(t);
  const input = request();
  assert.throws(() => deck.recheck({ ...input, sessionId: randomUUID() }), /review changed/i);
  assert.throws(() => deck.recheck({ ...input, conversationId: 'T2' }), /flag changed/i);
  assert.throws(() => deck.recheck({ ...input, recheckKey: '0'.repeat(64) }), /flag changed/i);
  const read = Promise.withResolvers();
  host.waitForMembership = read.promise;
  try {
    assert.equal(deckRpc.deckRecheck.output.parse(deck.recheck(input)).status, 'queued');
    assert.equal(deck.recheck(input).status, 'queued');
    assert.equal(deck.owns(scope.accountId, 'T1', 'M1'), true);
    assert.equal(result().lane, 'preparing');
    assert.equal(view().attentionCount, 1);
    assert.equal(result().attention.reason, 'An earlier preparation failed.');
  } finally {
    read.resolve();
  }
  await until(() => result().threadId === 'thread');
  assert.equal(deck.recheck(input).status, 'working');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].via, 'spawn');
  assert.match(dispatched[0].prompt, new RegExp(input.recheckKey));
  await assert.rejects(publish(), /active preparation/);
  await assert.rejects(publish(input.recheckKey, 'other-thread'), /active preparation/);
  assert.equal(view().attentionCount, 1);
  await publish(input.recheckKey);
  assert.equal(deck.recheck(input).status, 'recovered');
  assert.equal(view().attentionCount, 0);
  assert.equal(view().current, 'T1');
  assert.equal(result().lane, 'now');
  assert.ok(result().revision && result().card.items.some(item => item.type === 'action' && item.available));
  assert.equal(result().result, undefined);
  assert.equal(host.memberReads, 1);
});

test('rechecking a legacy review thread reuses its binding and reports continued failure', async t => {
  const { deck, host, result, request, until, publish, dispatched } = blockedPreparation(t, {
    threadId: 'thread', startingIds: ['M1'], prep: 'sent', prompts: 3,
  });
  const first = request();
  deck.recheck(first);
  await until(() => dispatched.length === 1);
  assert.equal(dispatched[0].via, 'send');
  host.busy = false;
  await until(() => result().recheck.status === 'failed');
  assert.equal(result().lane, 'preparing');
  assert.match(result().attention.reason, /without a verified card/);
  assert.match(result().attention.nextStep, /Open the BB conversation/);
  assert.equal(deck.recheck(first).status, 'failed');
  assert.equal(dispatched.length, 1);
  const second = request();
  assert.notEqual(first.recheckKey, second.recheckKey);
  deck.recheck(second);
  assert.throws(() => deck.recheck(first), /flag changed/i);
  await until(() => dispatched.length === 2);
  await assert.rejects(publish(first.recheckKey), /active preparation/);
  await publish(second.recheckKey);
  assert.equal(result().lane, 'now');
  assert.deepEqual(dispatched.map(row => row.via), ['send', 'send']);
});

test('unavailable membership or evidence preserves attention without dispatch or mailbox work', async t => {
  for (const reason of ['provider failure', 'mail left folder', 'archive held by earlier review']) await t.test(reason, async t => {
    const { deck, f, host, logs, result, request, until, dispatched } = blockedPreparation(t, { threadId: 'thread',
      originalLink: { emailId: 'M1', url: fixture().messages[0].url } });
    if (reason === 'provider failure') f.outcomes.evidenceOverride = method => {
      throw new Error('SYNTHETIC_PRIVATE_PROVIDER_DATA from ' + method);
    };
    if (reason === 'mail left folder') host.inFolder = false;
    if (reason === 'archive held by earlier review') {
      host.held = true;
      host.holder = { sessionId: randomUUID(), conversationId: 'T0' };
    }
    const input = request();
    deck.recheck(input);
    await until(() => result().recheck.status === 'failed');
    assert.equal(deck.recheck(input).status, 'failed');
    assert.equal(result().lane, 'preparing');
    assert.equal(result().sourceUrl, reason === 'mail left folder' ? undefined : f.messages[0].url);
    assert.match(result().attention.nextStep, /Fastmail|pending follow-up/);
    assert.doesNotMatch(JSON.stringify(result()), /session history|Personal project/);
    assert.ok(logs.some(log => log.includes('outcome=blocked')));
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PRIVATE|M1\b/);
    assert.deepEqual(dispatched, []);
  });
});

test('a recheck hides a BB conversation when its Review binding no longer matches', async t => {
  const { deck, host, result, request, until, dispatched } = blockedPreparation(t, { threadId: 'thread' });
  host.bindingMismatch = true;
  deck.recheck(request());
  await until(() => result().recheck.status === 'failed');
  assert.equal(result().threadId, undefined);
  assert.match(result().sourceUrl, /T1\.M1/);
  assert.deepEqual(dispatched, []);
});

test('an unconfirmed spawn is read back before reusing the thread and never spawns twice', async t => {
  const { deck, host, result, request, until, dispatched, publish } = blockedPreparation(t);
  host.loseSpawnResponse = true;
  deck.recheck(request());
  await until(() => result().recheck.status === 'failed');
  deck.recheck(request());
  await until(() => result().recheck.status === 'failed');
  assert.match(result().attention.reason, /confirm whether it created/);
  assert.deepEqual(dispatched.map(row => row.via), ['spawn']);
  host.threadId = 'thread';
  const input = request();
  deck.recheck(input);
  await until(() => dispatched.length === 2);
  await publish(input.recheckKey);
  assert.equal(result().lane, 'now');
  assert.deepEqual(dispatched.map(row => row.via), ['spawn', 'send']);
});

test('manual completion and approved follow-up results are outside preparation recheck', async t => {
  const { deck, request, result } = blockedPreparation(t);
  const input = request();
  await deck.markDone({ sessionId: input.sessionId, conversationId: input.conversationId, resultKey: result().markDoneKey });
  assert.throws(() => deck.recheck(input), /flag changed/i);
  assert.ok(result().result.markedDoneAt);

  const applied = blockedPreparation(t, { status: 'needs_you', result: {
    status: 'needs_you', archiveHeld: true, archiveState: 'not_run', sentence: 'Check follow-up', items: [],
  } });
  assert.equal(applied.result().recheckKey, undefined);
  assert.throws(() => applied.deck.recheck({ ...input, sessionId: applied.sessionId }), /flag changed/i);
  assert.equal(applied.result().result.archiveHeld, true);
});

test('a flagged entry with its own thread opens it, reopening an archived thread', async t => {
  const { deck, host, result, open, helps, sessionId } = blockedPreparation(t, { threadId: 'thread' });
  assert.deepEqual(result().attention.thread, { state: 'open', threadId: 'thread', role: 'review' });
  assert.deepEqual(await open(), { outcome: 'opened', threadId: 'thread', role: 'review' });
  assert.deepEqual(host.reopened, ['thread'], 'Review asks BB to reopen the thread before linking to it');
  host.reopenFails = true;
  await assert.rejects(open(), /could not reopen/);
  await assert.rejects(deck.openThread({ sessionId, conversationId: 'T2' }), /not flagged Needs you/);
  await assert.rejects(deck.openThread({ sessionId: randomUUID(), conversationId: 'T1' }), /review changed/i);
  assert.deepEqual(helps, []);
});

test('a flagged entry without a thread starts one briefed for that entry, and only one', async t => {
  const fixture = blockedPreparation(t);
  const { host, result, open, helps, sessionId, logs } = fixture;
  const before = result();
  assert.deepEqual(before.attention.thread, { state: 'start' });
  const [first, second] = await Promise.all([open(), open()]);
  assert.deepEqual(first, { outcome: 'started', threadId: 'help-1', role: 'help' });
  assert.deepEqual(second, first, 'a second click while starting shares the same thread');
  assert.equal(helps.length, 1);
  const { project, entry, prompt, subject, parent, holder } = helps[0];
  assert.deepEqual({ project, entry, subject, parent, holder },
    { project: 'personal', entry: { sessionId, conversationId: 'T1' }, subject: 'Loading entrance', parent: 'parent', holder: undefined });
  for (const text of [sessionId, '"conversationId":"T1"', before.attention.reason, before.attention.nextStep, before.recheckKey,
    before.markDoneKey, 'inbox_review_read {}', 'inbox_review_history', 'inbox_review_recheck', 'inbox_review_mark_done',
    'adds no authority over mail', 'explicit request in this thread'])
    assert.ok(prompt.includes(text), 'the brief names ' + text);
  assert.doesNotMatch(prompt, /follow_up|stands in/, 'a stopped preparation has no follow-up to record');
  assert.deepEqual(result().attention.thread, { state: 'open', threadId: 'help-1', role: 'help' });
  assert.deepEqual(await open(), { outcome: 'opened', threadId: 'help-1', role: 'help' });
  await fixture.restart();
  fixture.change(row => { delete row.helpThreadId; });
  assert.deepEqual(await open(), { outcome: 'opened', threadId: 'help-1', role: 'help' }, 'a reload finds the thread by its binding');
  assert.equal(helps.length, 1);
  assert.deepEqual(host.reopened, ['help-1', 'help-1']);
  assert.deepEqual(logs, []);
});

test('an unconfirmed start is read back before another thread is started', async t => {
  const fixture = blockedPreparation(t);
  const { host, result, open, helps, logs } = fixture;
  host.loseHelpResponse = true;
  assert.deepEqual(await open(), { outcome: 'unconfirmed' });
  assert.deepEqual(result().attention.thread, { state: 'start' });
  assert.deepEqual(await open(), { outcome: 'unconfirmed' }, 'Review waits for BB instead of starting a second thread');
  assert.equal(helps.length, 1);
  assert.deepEqual(logs, ['Inbox Zero attention_thread_spawn unconfirmed']);
  await fixture.restart();
  host.helpListed = true;
  assert.deepEqual(await open(), { outcome: 'opened', threadId: 'help-1', role: 'help' });
  assert.equal(helps.length, 1);

  const never = blockedPreparation(t);
  never.host.loseHelpResponse = true;
  await never.open();
  never.change(row => { row.helpSpawnAt -= 61_000; });
  never.host.loseHelpResponse = false;
  assert.deepEqual(await never.open(), { outcome: 'started', threadId: 'help-2', role: 'help' },
    'a thread BB never created does not leave the entry without one');
});

test('an archive held by an earlier review opens the original review thread', async t => {
  const retired = 'An earlier review is holding this archive for a pending follow-up. Find the original review thread in session history.';
  const { deck, host, result, open, helps, request, until } = blockedPreparation(t, { detail: retired });
  const earlier = { sessionId: randomUUID(), conversationId: 'T0' };
  const holdsIt = earlier.sessionId + '/' + earlier.conversationId;
  host.held = true;
  host.holder = { ...earlier, threadId: 'original' };
  host.bound.original = holdsIt;
  const flagged = (thread, nextStep) => {
    assert.deepEqual(result().attention, { reason: 'An earlier review is holding this archive for a pending follow-up.', nextStep, thread });
    assert.doesNotMatch(JSON.stringify(result()), /session history/);
  };
  const original = { state: 'open', threadId: 'original', role: 'earlier_review' };
  const openOriginal = 'Open the earlier review thread to settle the pending follow-up, then recheck preparation.';
  flagged(original, openOriginal);
  assert.deepEqual(await open(), { outcome: 'opened', threadId: 'original', role: 'earlier_review' });
  assert.deepEqual(host.reopened, ['original']);
  deck.recheck(request());
  await until(() => result().recheck?.status === 'failed');
  flagged(original, openOriginal);

  // History has no thread for the earlier review. Review finds it by its binding.
  host.holder = earlier;
  host.found = { [holdsIt]: 'original' };
  flagged({ state: 'start' }, 'Start a thread to settle the pending follow-up, then recheck preparation.');
  assert.deepEqual(await open(), { outcome: 'opened', threadId: 'original', role: 'earlier_review' });
  flagged(original, openOriginal);
  assert.deepEqual(helps, []);

  // The original thread is gone. The started thread says so and stands in for the earlier review.
  host.found = {};
  host.bound = {};
  assert.deepEqual(await open(), { outcome: 'started', threadId: 'help-1', role: 'help' });
  assert.deepEqual(helps[0].holder, earlier);
  assert.match(helps[0].prompt, /could not find that earlier review's original thread, so this new thread stands in for it/);
  for (const text of [earlier.sessionId, 'inbox_review_complete_follow_up', 'inbox_review_report_follow_up'])
    assert.ok(helps[0].prompt.includes(text));
  flagged({ state: 'open', threadId: 'help-1', role: 'help' }, 'Open the thread to settle the pending follow-up, then recheck preparation.');
  assert.deepEqual(await open(), { outcome: 'opened', threadId: 'help-1', role: 'help' });

  host.held = false;
  host.holder = undefined;
  assert.equal(result().attention.reason, 'The earlier review no longer holds this archive.');
  assert.equal(result().attention.nextStep, 'Recheck preparation to continue.');
});

test('Screener preparation offers an unchecked exact-message unsubscribe for an unwanted ticket promotion', async t => {
  const f = fixture();
  f.outcomes.sender = 'offers@recreation.example';
  f.outcomes.contactAvailable = true;
  const subject = 'Climbing passes on sale until Friday';
  const excerpt = 'Book by Friday for half-price climbing passes.';
  f.messages[0] = { ...f.messages[0], subject, text: excerpt + '\nUnsubscribe from ticket offers.' };
  const rows = [{ conversationId: 'T1', emailId: 'M1', subject }];
  const inspected = [];
  f.extra.unsubscribeReviewInspect = input => {
    inspected.push(input);
    return { candidate: { listId: 'tickets.recreation.example', listName: 'Ticket offers', method: 'one_click',
      fingerprint: digest('tickets') }, reason: 'verified' };
  };
  let saved = { revision: 0, session: null };
  let prompt;
  const deck = decisionDeck({ read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } }, {
    review: f.review, diagnose: () => {},
    folder: async () => ({ folder: 'Screener', projectId: 'personal' }),
    page: async () => ({ status: 'page', state: 'fixture', total: 1, rows }),
    conversation: async () => ({ rows }), skim: async () => ({ rows: [] }),
    membership: async () => rows.map(row => ({ ...row, inFolder: true })),
    find: async () => undefined, parent: async () => 'parent', reopen: async () => true,
    spawn: async (_project, _session, _conversation, input) => { prompt = input; return 'thread'; },
    matches: async threadId => threadId === 'thread', state: async () => ({ busy: true, pending: [] }),
    send: async () => {}, archive: async () => 'archived',
  });
  t.after(() => deck.dispose());
  const view = () => deckRpc.deckRead.output.parse(deck.view()).session;
  const until = async condition => {
    for (let attempt = 0; attempt < 20 && !condition(); attempt++) { await deck.wake(); await setImmediate(); }
    assert.ok(condition(), 'Review reached the expected state');
  };
  await deck.start(scope);
  await until(() => view().conversations[0]?.threadId === 'thread');
  assert.match(prompt, /Load the screener-triage skill/);
  assert.match(prompt, /unchecked row with recommended: false/);
  assert.match(prompt, /comparable ticket promotions from the exact address that the user previously discarded/);
  assert.match(prompt, /Earlier discards can support offering Unsubscribe alongside Feed/);
  assert.match(prompt, /Lack of advance permission to unsubscribe does not prevent offering the row/);
  assert.match(prompt, /"emailIds":\["M1"\]/);

  // Stand in for a scout that found two comparable offers in Trash from the exact sender.
  const sessionId = view().id;
  const conversationId = 'T1';
  await deck.publish('thread', proposal.parse({
    context: 'This ticket offer expires Friday. Two earlier ticket offers from this exact address were discarded.',
    excerpt, senderRouting: 'Feed', items: [{ type: 'unsubscribe', recommended: false }],
  }), { inboxReviewSession: sessionId, inboxReviewConversation: conversationId });
  const ready = view().conversations[0];
  assert.equal(view().current, conversationId);
  assert.deepEqual(inspected, [{ account: scope.accountId, emailId: 'M1' }]);
  assert.deepEqual(ready.card.items, [{ id: 'i0', type: 'unsubscribe', label: 'Unsubscribe',
    detail: 'Ticket offers · One-click unsubscribe', recommended: false, available: true },
  { id: 'i1', type: 'route', label: 'Route sender to Feed',
    detail: 'offers@recreation.example · Future mail goes to Feed under your Fastmail rules. Creates a Fastmail contact.',
    recommended: false, available: true }]);
  assert.deepEqual(operationNames(f), []);

  deck.submit({ sessionId, conversationId, revision: ready.revision, selected: [], requestId: randomUUID() });
  await until(() => view().conversations[0]?.status === 'done');
  assert.deepEqual(operationNames(f), ['archive']);
});

// The synthetic Screener from the iteration 005 brief.
const window = { after: '2026-12-01T08:00:00Z', before: '2026-12-20T08:00:00Z' };
const fastmail = { provider: 'fastmail', calendarId: 'C1', query: 'Museum trip', windows: [window] };
const googleCalendar = { provider: 'google', account: 'me@example.test', calendarId: 'primary', query: 'Museum trip', window };
for (const calendar of [fastmail, googleCalendar]) {
  test(`ticket creation on ${calendar.provider} uses the approved earlier email and holds archive on uncertain read-back`, async () => {
    for (const mode of ['include', 'omit', 'unavailable', 'changed', 'uncertain']) {
      const f = fixture();
      const earlier = { ...f.original('Mticket'), subject: 'Your museum ticket' };
      f.messages.push({ ...earlier, text: 'Synthetic ticket' });
      const conversation = { ...target, emailIds: ['Mticket', 'M1'] };
      const source = await f.review.readMail(conversation);
      assert.equal(source.mail.message.id, 'M1');
      f.extra.archive = input => { f.operations.push(['archive', input]); return 'confirmed'; };
      let reads = 0;
      f.extra.readEmailPermalink = input => {
        assert.deepEqual(input, { accountId: target.accountId, emailId: earlier.id });
        reads++;
        if (mode === 'unavailable' || mode === 'changed' && reads > 1) return { status: 'unavailable' };
        return { status: 'verified', ...input, subject: earlier.subject, receivedAt: earlier.receivedAt, url: earlier.url,
          conversationId: target.conversationId, identity: digest(earlier.id) };
      };
      f.extra.bindMailConnection = input => {
        assert.deepEqual(input, { accountId: target.accountId, emailId: 'M1' });
        return { connectionBinding: 'dfcaab41-463c-4955-be08-51f3b3adb27f' };
      };
      const state = { events: [], incomplete: false, calendars: [{ id: 'C1', name: 'Personal' }],
        createAvailable: true, updateAvailable: true, descriptionAvailable: true, proof: digest('no duplicate') };
      f.extra.findCalendarEvents = () => state;
      f.extra.inboxZeroEventState = () => state;
      f.extra.inboxZeroGoogleEventState = () => state;
      for (const method of ['createCalendarEvent', 'inboxZeroEventWrite', 'inboxZeroGoogleEventWrite'])
        f.extra[method] = input => {
          f.operations.push([method, input]);
          return { state: mode === 'uncertain' ? 'uncertain' : 'confirmed', eventId: 'saved-ticket' };
        };
      const [row] = await f.review.prepare(conversation, source, card([{ type: 'event', sourceEmailId: earlier.id,
        calendar, title: 'Museum trip', start: '2026-12-10T11:00', timeZone: 'America/Vancouver', duration: 'PT2H' }]));
      assert.equal(row.available, true);
      assert.equal(row.eventSource.status, mode === 'unavailable' ? 'unavailable' : 'available');
      if (row.eventSource.status === 'available') assert.equal(row.eventSource.subject, earlier.subject);
      const includeEventSourceLink = !['omit', 'unavailable'].includes(mode);
      const outcome = await f.review.execute(conversation, source, [row], new AbortController().signal,
        undefined, undefined, undefined, { includeEventSourceLink });
      if (mode === 'changed') {
        assert.deepEqual(outcome, { changed: true });
        assert.deepEqual(f.operations, []);
        continue;
      }
      const [method, write] = f.operations[0];
      if (mode !== 'unavailable') assert.equal(method, 'createCalendarEvent');
      if (includeEventSourceLink) {
        assert.ok(write.description.includes(earlier.url));
        assert.ok(!write.description.includes(source.mail.message.url));
        assert.equal(Object.hasOwn(write, 'emailId'), false);
      } else assert.equal(write.description, undefined);
      if (mode === 'uncertain') {
        assert.equal(outcome.result.archiveState, 'not_run');
        assert.equal(outcome.result.items[0].eventId, 'saved-ticket');
        assert.equal(f.operations.length, 1);
      } else assert.equal(outcome.result.status, 'done');
    }
  });
}

test('a ticket nomination outside the approved conversation never reaches the permalink RPC', async () => {
  const f = fixture();
  const state = { events: [], incomplete: false, proof: digest('empty calendar') };
  f.extra.findCalendarEvents = () => state;
  let permalinkReads = 0;
  f.extra.readEmailPermalink = () => { permalinkReads++; return { status: 'unavailable' }; };
  const [row] = await f.review.prepare(target, await f.review.readMail(target), card([{ type: 'event', sourceEmailId: 'M2',
    calendar: googleCalendar, title: 'Museum trip', start: '2026-12-10T11:00', timeZone: 'America/Vancouver', duration: 'PT2H' }]));
  assert.equal(permalinkReads, 0);
  assert.equal(row.available, true);
  assert.equal(row.eventSource.status, 'unavailable');
});

test('a Google event with guests can append the approved ticket link to its current description', async () => {
  const f = fixture();
  const original = f.original(target.anchorId);
  f.extra.readEmailPermalink = input => ({ status: 'verified', ...input, conversationId: target.conversationId,
    identity: digest(input.emailId), url: original.url, subject: original.subject, receivedAt: original.receivedAt });
  const before = { eventId: 'E1', title: 'Museum trip', start: '2026-12-10T11:00:00',
    timeZone: 'America/Vancouver', duration: 'PT2H', organizerSelf: true, attendeeCount: 1, description: '<b>Bring ID</b>' };
  let proof = digest(before);
  f.extra.readCalendarEvent = () => ({ events: [before], incomplete: false, proof });
  f.extra.updateCalendarEvent = input => {
    f.operations.push(['updateCalendarEvent', input]);
    return { state: 'confirmed', eventId: 'E1' };
  };
  const snapshot = await f.review.readMail(target);
  const [row] = await f.review.prepare(target, snapshot, card([{ type: 'event', sourceEmailId: target.anchorId,
    calendar: googleCalendar, eventId: before.eventId, title: before.title, start: before.start, timeZone: before.timeZone, duration: before.duration }]));
  assert.equal(row.eventSource.status, 'available');
  assert.match(row.detail, /Guests are notified/);
  const execute = () => f.review.execute(target, snapshot, [row], new AbortController().signal,
    undefined, undefined, undefined, { includeEventSourceLink: true });
  const reviewedProof = proof;
  proof = digest('event changed');
  assert.deepEqual(await execute(), { changed: true });
  assert.deepEqual(f.operations, []);
  proof = reviewedProof;
  assert.equal((await execute()).result.status, 'done');
  assert.equal(f.operations[0][1].description, before.description + '<br><br><a href="' + original.url +
    '">Open ticket email in Fastmail</a>');
});

function trip(f, start = '2026-12-10T10:00:00') {
  const state = () => ({ events: [{ eventId: 'E1', calendarId: 'C1', calendarName: 'Family', title: 'Museum trip', start,
    timeZone: 'America/Vancouver', duration: 'PT2H', attendeeCount: 0, participants: [] }], incomplete: false,
  calendars: [{ id: 'C1', name: 'Family' }], createAvailable: true, updateAvailable: true, proof: digest(start) });
  f.extra.inboxZeroEventState = state;
  f.extra.inboxZeroEventWrite = input => {
    f.operations.push(['inboxZeroEventWrite', input]);
    if (input.expected !== digest(start)) return { state: 'changed' };
    start = input.start;
    return { state: 'confirmed', eventId: 'E1' };
  };
}
function correspondence(f) {
  const links = [];
  const read = () => ({ active: { links: [...links] }, archived: { links: [] }, snoozed: { links: [] } });
  f.extra.readCorrespondence = read;
  f.extra.inspectReviewCorrespondence = () => 'receipt_missing';
  f.extra.addCorrespondence = input => {
    f.operations.push(['addCorrespondence', input]);
    links.push({ url: input.url, title: input.title });
    return { state: 'added', operationId: input.operationId };
  };
  return links;
}

test('(a) an HTML-only newsletter prepares and unsubscribes with one click, then archives', async () => {
  for (const method of ['one_click', 'web']) {
    const f = fixture();
    f.outcomes.evidenceOverride = (name, value) => name === 'readMailEvidence'
      ? { ...value, messages: [], coverage: { total: 1, incomplete: true }, bodyUnavailable: 'no_visible_html' } : value;
    f.extra.unsubscribeReviewInspect = input => {
      assert.deepEqual(input, { account: target.accountId, emailId: 'M1' });
      return { candidate: { listId: 'news.example', listName: 'Club news', method, fingerprint: digest('list') }, reason: 'verified' };
    };
    f.extra.unsubscribeReviewApply = input => {
      f.operations.push(['unsubscribeReviewApply', input]);
      return method === 'web' ? { status: 'needs_user', method: 'browser', reason: 'manual_browser_required' } : { status: 'confirmed', reason: 'one_click' };
    };
    const source = await f.review.readMail(target);
    const [row] = await f.review.prepare(target, source, card([{ type: 'unsubscribe', recommended: true }]));
    assert.equal(row.label, 'Unsubscribe');
    assert.match(row.detail, method === 'web' ? /Club news · Website only/ : /Club news · One-click/);
    const { result } = await f.review.execute(target, source, [row], new AbortController().signal);
    assert.deepEqual(operationNames(f), ['unsubscribeReviewApply', 'archive']);
    assert.equal(f.operations[0][1].fingerprint, digest('list'));
    if (method === 'web') {
      assert.equal(result.status, 'needs_you');
      assert.deepEqual(result.items.map(item => [item.status, item.sentence]), [['needs_you', 'Finish on the website.']]);
      assert.match(result.sentence, /^Archived the email\. Unsubscribe: Finish on the website\.$/);
    } else assert.equal(result.sentence, 'Unsubscribed and archived the email.');
  }
});

test('(b) a moved school trip offers the old and new times, the project action and the correspondence link', async () => {
  const f = fixture();
  trip(f);
  correspondence(f);
  const value = card([{ type: 'event', recommended: true, calendar: fastmail, eventId: 'E1', title: 'Museum trip',
    start: '2026-12-10T11:00', timeZone: 'America/Vancouver', duration: 'PT2H' }, action,
  { type: 'correspondence', project, recommended: true }]);
  const source = await f.review.readMail(target);
  const rows = await f.review.prepare(target, source, value);
  assert.deepEqual(rows.map(row => [row.type, row.label, row.available]), [
    ['event', 'Change event to 11:00', true], ['action', 'Add GTD action', true], ['correspondence', 'Link conversation to project', true]]);
  assert.equal(rows[0].detail, 'Museum trip · Thu, Dec 10, 10:00 → 11:00 · Family');
  const { result } = await f.review.execute(target, source, rows, new AbortController().signal);
  assert.equal(result.status, 'done', result.sentence);
  assert.deepEqual(operationNames(f), ['addAction', 'addCorrespondence', 'inboxZeroEventWrite', 'archive']);
  assert.deepEqual(f.operations[1][1].url, source.mail.message.url);
  assert.deepEqual(f.operations[2][1], { accountId: target.accountId, emailId: 'M1', query: 'Museum trip', windows: [window], calendarId: 'C1',
    participants: [], title: 'Museum trip', start: '2026-12-10T11:00', timeZone: 'America/Vancouver', duration: 'PT2H',
    expected: digest('2026-12-10T10:00:00'), eventId: 'E1' });
  assert.equal(result.sentence, 'Added the GTD action, linked the conversation to the project, updated the calendar, and archived the email.');
  // Linking twice is offered as unavailable.
  assert.equal((await f.review.prepare(target, source, value))[2].available, false);
});

test('(b) a calendar change seen at the conditional write re-prepares the card before anything is written', async () => {
  const f = fixture();
  trip(f);
  const rows = await f.review.prepare(target, await f.review.readMail(target), card([{ type: 'event', calendar: fastmail, eventId: 'E1',
    title: 'Museum trip', start: '2026-12-10T11:00', timeZone: 'America/Vancouver', duration: 'PT2H' }]));
  trip(f, '2026-12-10T10:30:00');
  assert.deepEqual(await f.review.execute(target, await f.review.readMail(target), rows, new AbortController().signal), { changed: true });
  assert.deepEqual(operationNames(f), ['inboxZeroEventWrite']);
});

test('(c) a Gmail invitation read in Fastmail is accepted from the invited Google account', async () => {
  const f = fixture();
  const gmail = 'me@gmail.example';
  const state = () => ({ event: { title: 'Planning', start: '2026-12-11T09:00:00', organizer: 'host@example.test' },
    self: { email: gmail, status: 'needsAction' }, proof: digest('invite') });
  f.extra.inboxZeroGoogleInviteState = input => {
    assert.deepEqual(input, { account: gmail, calendarId: 'primary', eventId: 'abc123' });
    return state();
  };
  f.extra.inboxZeroGoogleInviteReply = input => {
    f.operations.push(['inboxZeroGoogleInviteReply', input]);
    return { state: 'confirmed', eventId: 'abc123' };
  };
  const source = await f.review.readMail(target);
  const [row] = await f.review.prepare(target, source, card([{ type: 'invitation', recommended: true,
    calendar: { provider: 'google', account: gmail }, eventId: 'abc123', response: 'accepted' }]));
  assert.equal(row.label, 'Accept invitation');
  assert.equal(row.detail, 'Planning · Fri, Dec 11, 09:00 · as me@gmail.example · Google Calendar');
  const { result } = await f.review.execute(target, source, [row], new AbortController().signal);
  assert.equal(result.status, 'done');
  assert.deepEqual(f.operations[0], ['inboxZeroGoogleInviteReply', { account: gmail, calendarId: 'primary', eventId: 'abc123',
    response: 'accepted', expected: digest('invite') }]);
  assert.equal(result.items[0].sentence, 'You accepted the invitation.');
});

test('a Fastmail invitation needs the exact invited identity, and an uncertain reply is never repeated', async () => {
  const f = fixture();
  let identity = false;
  f.extra.inboxZeroInviteState = () => ({ event: { title: 'Planning', start: '2026-12-11T09:00:00', organizer: 'host@example.test' },
    invited: { email: 'me@example.test', status: 'needs-action' }, identity, available: true, incomplete: false, proof: digest('invite') });
  f.extra.inboxZeroInviteReply = input => { f.operations.push(['inboxZeroInviteReply', input]); return { state: 'uncertain' }; };
  const value = card([{ type: 'invitation', calendar: { ...fastmail, invited: 'me@example.test' }, eventId: 'E1', response: 'declined' }]);
  const source = await f.review.readMail(target);
  const [refused] = await f.review.prepare(target, source, value);
  assert.equal(refused.available, false);
  assert.match(refused.problem, /not one of this Fastmail account’s own addresses/);
  identity = true;
  const [row] = await f.review.prepare(target, source, value);
  assert.equal(row.label, 'Decline invitation');
  const { result } = await f.review.execute(target, source, [row], new AbortController().signal);
  assert.equal(result.status, 'needs_you');
  assert.deepEqual(operationNames(f), ['inboxZeroInviteReply']);
  assert.match(result.items[0].sentence, /could not be confirmed/);
});

test('routing to Feed creates the contact with the sender name and covers a selected contact row', async () => {
  const f = fixture();
  Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true });
  const source = await f.review.readMail(target);
  const rows = await f.review.prepare(target, source, card([{ type: 'route', group: 'Feed', recommended: true }, { type: 'contact' }], { sender: alex }),
    await f.review.readContactProof(target.accountId, source));
  assert.deepEqual(rows.map(row => [row.type, row.label]), [['route', 'Route sender to Feed'], ['contact', 'Add Alex to Fastmail Contacts']]);
  const { result } = await f.review.execute(target, source, rows, new AbortController().signal);
  assert.equal(result.status, 'done');
  assert.deepEqual(operationNames(f), ['inboxZeroRouteWrite', 'archive']);
  assert.deepEqual(f.operations[0][1], { accountId: target.accountId, emailId: 'M1', group: 'Feed', expected: digest([alex.address, false]), name: 'Alex' });
  assert.deepEqual(result.items.map(item => item.status), ['done', 'done']);
  f.outcomes.groups = [{ name: 'Feed' }];
  const [routed] = await f.review.prepare(target, source, card([{ type: 'route', group: 'Paperwork' }]));
  assert.equal(routed.problem, 'The sender is already routed.');
});

test('Screener routing to Feed or Paperwork needs only the unchecked route row', async () => {
  for (const [group, existingContact] of [['Feed', false], ['Paperwork', true]]) {
    const f = fixture();
    Object.assign(f.outcomes, { sender: alex.address, contactAvailable: !existingContact, existingContact });
    const value = card([], { sender: alex, senderRouting: group });
    const { result } = await execute(f, value, ['route'], true);
    assert.equal(result.status, 'done');
    assert.equal(result.items[0].label, 'Route sender to ' + group);
    assert.deepEqual(operationNames(f), ['inboxZeroRouteWrite', 'archive']);
    assert.deepEqual(f.operations[0][1], { accountId: target.accountId, emailId: target.anchorId, group,
      expected: digest([alex.address, existingContact]), ...(existingContact ? {} : { name: alex.name }) });
  }
});

test('an unavailable classified route does not fall back to generic Contacts', async () => {
  const f = fixture();
  Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true, routeCandidates: [{ uid: 'feed', name: 'Feed' }] });
  const source = await f.review.readMail(target);
  const proof = await f.review.readContactProof(target.accountId, source);
  const rows = await f.review.prepare(target, source, card([], { senderRouting: 'Paperwork' }), proof);
  assert.deepEqual(rows.map(({ type, available, recommended }) => [type, available, recommended]), [['route', false, false]]);
  const explicit = card([{ type: 'route', group: 'Feed' }]);
  const offered = await f.review.prepare(target, source, explicit, proof);
  assert.deepEqual(offered.map(({ type, available }) => [type, available]), [['route', true]]);
  assert.deepEqual(await f.review.prepare(target, source, card([], { senderRouting: 'no_suggestion' }), proof), []);
  assert.deepEqual(f.operations, []);
});

const followUp = (id, effect, blocksArchive = false) => ({
  type: 'custom', id, evidenceIds: ['M1'],
  operation: { kind: 'follow_up', intent: 'investigate', target: 'Synthetic venue team', effect, blocksArchive },
});

async function customReview(t, validateCustom, f = fixture()) {
  const db = new DatabaseSync(':memory:');
  db.exec(historyMigration);
  const history = reviewHistory(db);
  const rows = [{ conversationId: 'T1', emailId: 'M1', subject: f.messages[0].subject }];
  let state = { revision: 0, session: null };
  const handoffs = [];
  const helps = [];
  const preparationPrompts = [];
  const host = { busy: true, pending: [], archive: async () => 'archived' };
  const diagnostics = [];
  const store = {
    held: history.held, holder: history.holder, completeDetached: history.completeDetached,
    read: () => structuredClone(state),
    save(next) { history.record(state.session, next.session); state = structuredClone(next); },
  };
  const ports = {
    review: f.review, diagnose: (...fields) => diagnostics.push(fields), validateCustom,
    folder: async () => ({ folder: 'Screener', projectId: 'personal' }),
    page: async () => ({ status: 'page', state: 'fixture', total: 1, rows }),
    conversation: async () => ({ rows }), skim: async () => ({ rows: [] }),
    membership: async () => rows.map(row => ({ ...row, inFolder: !host.moved })),
    find: async () => undefined, parent: async () => 'parent', reopen: async () => true,
    spawn: async (_project, _session, _conversation, prompt) => { preparationPrompts.push(prompt); return 'thread'; },
    matches: async id => id === 'thread' && !host.lost,
    help: {
      find: async () => undefined,
      spawn: async (_project, entry, prompt, _subject, _parent, holder) => {
        helps.push({ entry, prompt, holder });
        return 'help';
      },
      binding: async id => id === 'help' && helps[0] ? { ...helps[0].entry, ...(helps[0].holder ? { holder: helps[0].holder } : {}) } : undefined,
    },
    state: async () => host,
    send: async (threadId, prompt) => {
      handoffs.push({ threadId, prompt });
      if (prompt.startsWith('Refresh context')) host.busy = true;
      else await host.onSend?.(threadId, prompt);
    },
    archive: (...args) => host.archive(...args),
  };
  let deck = decisionDeck(store, ports);
  t.after(async () => { await deck.dispose(); db.close(); });
  const view = () => deckRpc.deckRead.output.parse(deck.view()).session;
  const until = async (condition, interval = 0) => {
    for (let attempt = 0; attempt < 30 && !condition(); attempt++) {
      await deck.wake();
      await (interval ? setTimeout(interval) : setImmediate());
    }
    assert.ok(condition(), 'Review reached the expected state');
  };
  await deck.start(scope);
  await until(() => view().conversations[0]?.threadId === 'thread');
  const sessionId = view().id;
  const binding = { inboxReviewSession: sessionId, inboxReviewConversation: 'T1' };
  return { f, deck, history, handoffs, helps, host, diagnostics, preparationPrompts, view, until, sessionId,
    open: conversationId => deck.openThread({ sessionId: view().id, conversationId }).then(({ view: _view, ...opened }) => opened),
    async restart() { await deck.dispose(); deck = decisionDeck(store, ports); },
    makeLegacyPending() { delete state.session.conversations[0].followUps; },
    makeLegacy() {
      const result = state.session.conversations[0].result;
      delete result.archiveHeld;
      for (const row of result.items) delete row.diagnostic;
    },
    publish: items => deck.publish('thread', card(items, { excerpt: 'Private synthetic message excerpt' }), binding),
    revise: (revision, items) => deck.revise('thread', binding, { revision, proposal: card(items) }),
    finishRefresh: (revision, refreshId, value, threadId = 'thread') =>
      deck.finishRefresh(threadId, binding, { revision, refreshId, proposal: value }),
    submit: (revision, selected) => deck.submit({ sessionId, conversationId: 'T1', revision, selected, requestId: randomUUID() }),
    read: args => history.read(historyInput.parse({ sessionId, ...args })),
  };
}

test('explicit Cc resumes the approved commands through lost replies and restart', async t => {
  const f = fixture();
  const from = 'bookings@example.org';
  const cc = ['coordinator@example.org'];
  const value = { ...draft, cc, body: 'Hi Nia, I would like to introduce our coordinator.' };
  const sent = { ...f.original('Msent'), receivedAt: '2026-12-01T18:00:00Z', text: draft.body };
  f.messages.push(sent);
  f.extra.inboxZeroReplyTrace = () => ({ drafts: [], sent: [sent], incomplete: false });
  const envelope = { mode: 'explicit_cc', from, to: [f.outcomes.sender], cc };
  const proof = digest(envelope);
  const preparations = [];
  const draftAttempts = [], editAttempts = [];
  let acceptedDraft, acceptedEdit, canAcknowledge = false, archived = false;
  f.extra.prepareReplyDraft = input => {
    preparations.push(input);
    return { state: 'ready', envelope, proof };
  };
  f.extra.saveReplyDraft = input => {
    draftAttempts.push(input);
    if (acceptedDraft) { assert.deepEqual(input, acceptedDraft); return 'accepted'; }
    acceptedDraft = input;
    f.operations.push(['saveReplyDraft', input]);
    throw new Error('synthetic draft acceptance response lost');
  };
  f.extra.inspectReplyDraft = ({ requestId }) => {
    assert.equal(requestId, acceptedDraft.requestId);
    const saved = f.original('Mdraft');
    if (!f.messages.some(row => row.id === saved.id)) f.messages.push({ ...saved, text: value.body });
    return { state: 'confirmed', draft: { emailId: saved.id, threadId: 'T1', url: saved.url } };
  };
  f.extra.changeAction = input => {
    editAttempts.push(input);
    if (!acceptedEdit) {
      acceptedEdit = input;
      f.operations.push(['changeAction', input]);
      f.notes.get(project.id)[0].status = 'in_progress';
    }
    assert.deepEqual(input, acceptedEdit);
    if (!canAcknowledge) throw new Error('synthetic GTD acceptance response lost');
    return 'accepted';
  };
  f.extra.archive = input => {
    if (input.reconcile) return archived ? 'confirmed' : 'uncertain';
    assert.equal(archived, false);
    assert.equal(input.emailId, 'M1');
    archived = true;
    f.operations.push(['archive', input]);
    throw new Error('synthetic archive response lost');
  };
  const review = await customReview(t, undefined, f);
  const live = () => review.view().conversations[0];
  const initial = await review.publish([action]);
  const { revision } = await review.revise(initial.revision, [action, value]);
  const row = live().card.items.find(row => row.type === 'draft');
  assert.deepEqual(row.draftEnvelope, envelope);
  assert.equal(row.available, true);
  assert.equal(row.recommended, false);
  assert.deepEqual(preparations, [{ accountId: scope.accountId, emailId: 'M1', threadId: 'T1',
    identity: digest('M1'), mode: 'explicit_cc', cc, body: value.body, format: 'text' }]);
  assert.equal(draftAttempts.length, 0);
  assert.throws(() => review.submit(revision, [row.id]), /cannot be applied together/);
  review.submit(revision, ['i0', row.id]);
  await review.until(() => editAttempts.length === 3, 150);
  assert.equal(live().lane, 'applying');
  assert.equal(live().attention, undefined);
  assert.equal(archived, false);
  await review.restart();
  canAcknowledge = true;
  await review.until(() => live().lane === 'done', 220);
  assert.equal(live().attention, undefined);
  assert.equal(live().result.archiveState, 'confirmed');
  assert.equal(live().result.items.find(item => item.type === 'draft').draft.url, f.original('Mdraft').url);
  assert.deepEqual(operationNames(f), ['addAction', 'saveReplyDraft', 'changeAction', 'archive']);
  assert.equal(draftAttempts.length, 2);
  assert.equal(f.notes.get(project.id).length, 1);
  assert.equal(f.notes.get(project.id)[0].status, 'in_progress');
  assert.equal(f.gtdReads.includes('mutationOutcome'), false);
  assert.deepEqual(acceptedDraft.draft, { accountId: scope.accountId, emailId: 'M1', threadId: 'T1', identity: digest('M1'),
    mode: 'explicit_cc', from, cc, body: value.body, format: 'text' });
  assert.equal(acceptedEdit.action.addedBy, f.operations[0][1].requestId);
});

test('explicit Cc preserves a save-before-archive approval', async () => {
  const f = fixture();
  const cc = ['coordinator@example.org'];
  const envelope = { mode: 'explicit_cc', from: 'organizer@example.org', to: [f.outcomes.sender], cc };
  const receipt = f.original('Mdraft');
  f.extra.prepareReplyDraft = () => ({ state: 'ready', envelope, proof: digest(envelope) });
  f.extra.saveReplyDraft = input => {
    f.operations.push(['saveReplyDraft', input]);
    f.messages.push({ ...receipt, text: draft.body });
    return 'accepted';
  };
  f.extra.inspectReplyDraft = () => ({ state: 'confirmed', draft: { emailId: 'Mdraft', threadId: 'T1', url: receipt.url } });
  const source = await f.review.readMail(target);
  const rows = await f.review.prepare(target, source, card([action, { ...draft, cc, archiveAfterGtd: 'applied' }]));
  const approval = randomUUID();
  let progress;
  const run = () => f.review.execute(target, source, rows, new AbortController().signal, undefined, undefined, undefined,
    { approval, resume: progress, checkpoint: next => { progress = structuredClone(next); } });
  f.outcomes.gtdOutcome = 'pending';
  assert.deepEqual(await run(), { retry: true });
  assert.deepEqual(operationNames(f), ['addAction', 'saveReplyDraft', 'changeAction']);
  f.outcomes.gtdOutcome = 'applied';
  assert.equal((await run()).result.status, 'done');
  assert.deepEqual(operationNames(f), ['addAction', 'saveReplyDraft', 'changeAction', 'archive']);
});

test('existing contact address goes from an unchecked proposal through approval, read-back and archive', async t => {
  const item = { type: 'contact_address', contactId: 'C1', existingAddress: 'alex.old@example.com' };
  assert.throws(() => card([{ ...item, recommended: true }]));
  assert.throws(() => card([item, { type: 'contact' }]));
  assert.throws(() => card([item, { type: 'route', group: 'Feed' }]));
  for (const state of ['confirmed', 'already_present', 'failed', 'uncertain']) await t.test(state, async subtest => {
    const f = fixture();
    f.outcomes.contactAvailable = true;
    f.outcomes.sender = 'alex.new@example.com';
    const { view, publish, revise, submit, until } = await customReview(subtest, undefined, f);
    const exact = { accountId: scope.accountId, emailId: 'M1', contactId: item.contactId, existingAddress: item.existingAddress };
    const proof = digest(exact);
    let status = 'already_present';
    f.extra.inboxZeroContactAddressState = input => {
      assert.deepEqual(input, exact);
      return { sender: f.outcomes.sender, target: { name: 'Alex Rivera' }, status, proof };
    };
    f.extra.inboxZeroContactAddressWrite = input => {
      f.operations.push(['inboxZeroContactAddressWrite', input]);
      return { state };
    };
    const first = await publish([item]);
    const [disabled] = view().conversations[0].card.items;
    assert.equal(disabled.available, false);
    assert.match(disabled.problem, /already on the contact/);
    assert.throws(() => submit(first.revision, [disabled.id]), /cannot be applied/);
    status = 'ready';
    const second = await revise(first.revision, [item]);
    const rows = view().conversations[0].card.items;
    assert.equal(rows.length, 1, 'the automatic create-contact row is suppressed');
    const [row] = rows;
    assert.equal(row.available, true);
    assert.equal(row.recommended, false);
    assert.equal(row.label, 'Add address to existing contact');
    assert.equal(row.detail, 'alex.new@example.com → Alex Rivera (alex.old@example.com)');
    assert.deepEqual(f.operations, []);
    submit(second.revision, [row.id]);
    const archived = state === 'confirmed' || state === 'already_present';
    await until(() => view().conversations[0]?.status === (archived ? 'done' : 'needs_you'));
    const { result } = view().conversations[0];
    assert.match(result.sentence, archived ? /archived the email/ : /The email was not archived/);
    assert.equal(result.items[0].status, archived ? 'done' : 'needs_you');
    assert.match(result.items[0].sentence, {
      confirmed: /Added and verified/, already_present: /already on the contact/,
      failed: /before saving/, uncertain: /Check Fastmail Contacts/,
    }[state]);
    assert.deepEqual(operationNames(f), ['inboxZeroContactAddressWrite', ...(archived ? ['archive'] : [])]);
    assert.deepEqual(f.operations[0][1], { ...exact, expected: proof });
  });
});

const refreshRequest = prompt => JSON.parse(/^Context refresh \(data\): (.+)$/m.exec(prompt)[1]);

test('context refresh checks for a new reply or draft and requires approval of the new revision', async t => {
  for (const kind of ['drafts', 'sent']) await t.test(kind, async t => {
    const { f, deck, view, publish, revise, submit, until, sessionId, handoffs, host, preparationPrompts, finishRefresh, read } =
      await customReview(t);
    assert.match(preparationPrompts[0], /bounded Sent and Drafts searches/);
    assert.match(preparationPrompts[0], /GTD People records.*active and past GTD projects/);
    assert.match(preparationPrompts[0], /meeting transcript/);
    const first = await publish([action, draft]);
    const edited = { ...draft, body: 'Hi Nia, we will also bring the room key.' };
    if (kind === 'sent') deck.refresh({ sessionId, conversationId: 'T1', revision: first.revision });
    const corrected = await revise(first.revision, [action, edited]);
    const found = f.original(kind === 'sent' ? 'Msent' : 'Mdraft', 'T2');
    f.extra.inboxZeroReplyTrace = () => ({ drafts: [], sent: [], incomplete: false, [kind]: [found] });
    const request = { sessionId, conversationId: 'T1', revision: corrected.revision };
    assert.equal(deck.refresh(request).session.conversations[0].refresh.status, 'working');
    assert.equal(deck.refresh(request).session.conversations[0].revision, corrected.revision);
    assert.throws(() => submit(corrected.revision, ['i0', 'i1']), /card changed/);
    host.busy = false;
    await until(() => handoffs.length === 1);
    const [{ threadId, prompt }] = handoffs;
    assert.equal(threadId, 'thread');
    const replyEvidence = JSON.parse(/^Verified direct Fastmail replies and drafts \(data\): (.+)$/m.exec(prompt)[1]);
    assert.deepEqual(replyEvidence[kind], [found]);
    const { refreshId, revision, prior } = refreshRequest(prompt);
    assert.equal(revision, corrected.revision);
    assert.equal(prior.items[1].body, edited.body);
    const updated = card([action], { context: 'The completed introduction project has the meeting notes. The new reply covers the room key.' });
    await assert.rejects(finishRefresh(revision, randomUUID(), updated), /revision/);
    await assert.rejects(finishRefresh(revision, refreshId, updated, 'other'), /revision/);
    await assert.rejects(revise(revision, [action, edited]), /revision/);
    const saved = await finishRefresh(revision, refreshId, updated);
    await assert.rejects(finishRefresh(revision, refreshId, updated), /revision/);
    const row = view().conversations[0];
    assert.equal(row.threadId, 'thread');
    assert.equal(row.refresh, undefined);
    assert.notEqual(row.revision, corrected.revision);
    assert.equal(row.revision, saved.revision);
    assert.deepEqual(row.card.replies[kind], [found]);
    assert.deepEqual(row.card.items.map(item => item.type), ['action']);
    assert.throws(() => submit(corrected.revision, ['i0', 'i1']), /card changed/);
    assert.throws(() => deck.refresh(request), /card changed/);
    const events = read({ limit: 100 }).events;
    assert.ok(events.some(event => event.state === 'corrected' && event.revision === corrected.revision && event.proposalId === 'draft'));
    assert.ok(events.some(event => event.event === 'removed' && event.previousRevision === corrected.revision && event.proposalId === 'draft'));
    assert.ok(events.every(event => !['approval', 'outcome'].includes(event.event)));
    assert.deepEqual(f.operations, []);
  });
});

test('a failed refresh keeps the checklist visible and can be retried with unavailable optional evidence', async t => {
  const { f, deck, view, publish, submit, until, sessionId, handoffs, host, finishRefresh } = await customReview(t);
  const first = await publish([action, draft]);
  const request = { sessionId, conversationId: 'T1', revision: first.revision };
  f.extra.inboxZeroReplyTrace = () => { throw new Error('SYNTHETIC_PRIVATE_REPLY_BODY'); };
  deck.refresh(request);
  host.busy = false;
  await until(() => handoffs.length === 1);
  const interrupted = refreshRequest(handoffs[0].prompt);
  host.busy = false;
  await until(() => view().conversations[0].refresh?.status === 'failed');
  const failed = view().conversations[0];
  assert.equal(failed.card.items.length, 2);
  assert.equal(failed.lane, 'now');
  assert.equal(failed.attention.reason, failed.refresh.message);
  assert.throws(() => submit(first.revision, []), /card changed/);
  deck.refresh(request);
  await until(() => handoffs.length === 2);
  const retried = refreshRequest(handoffs[1].prompt);
  assert.notEqual(interrupted.refreshId, retried.refreshId);
  await assert.rejects(finishRefresh(first.revision, interrupted.refreshId, card([])), /revision/);
  f.notes.get(project.id).push({ line: 1, text: action.title + ' 📅 2026-12-12 [[Contexts/Email]]', status: 'todo' });
  await finishRefresh(first.revision, retried.refreshId, card([action, draft], {
    context: 'The project already has an open action. Fastmail reply evidence was unavailable.',
  }));
  const row = view().conversations[0];
  assert.equal(row.card.replies.status, 'unavailable');
  assert.deepEqual(row.card.items.map(item => [item.available, item.problem]),
    [[false, 'This action already exists.'], [false, 'Needs the GTD action.']]);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /SYNTHETIC_PRIVATE_REPLY_BODY/);
  assert.deepEqual(f.operations, []);
});

test('a verified external reply disables draft preparation and prevents an older approval from adding its prerequisite action', async () => {
  const f = fixture();
  const snapshot = await f.review.readMail(target);
  const before = await f.review.prepare(target, snapshot, card([action, draft]));
  assert.ok(before.every(row => row.available));
  f.extra.inboxZeroReplyTrace = () => ({ drafts: [], sent: [f.original('Msent', 'T2')], incomplete: false });
  const after = await f.review.prepare(target, snapshot, card([action, draft]));
  assert.equal(after[1].problem, 'A reply was already sent for this email.');
  assert.deepEqual(await f.review.execute(target, snapshot, before, new AbortController().signal), { changed: true });
  assert.deepEqual(f.operations, []);
});

test('custom proposals have bounded payloads and distinct IDs', () => {
  const row = followUp(randomUUID(), 'Check the venue schedule');
  assert.throws(() => card([row, row]));
  assert.throws(() => card([followUp(randomUUID(), 'x'.repeat(261))]));
  assert.throws(() => card([{ ...row, recommended: true }]));
  assert.throws(() => card([{ ...row, evidenceIds: ['M1', 'M1'] }]));
  assert.equal(card([row, followUp(randomUUID(), 'Check the arrival time')]).items.length, 2);
});

test('two custom rows are approved independently, and a correction invalidates the old revision and verdict', async t => {
  const checked = [];
  const exact = { type: 'custom', id: randomUUID(), evidenceIds: ['M1'], operation: { kind: 'link_conversation', project } };
  const manual = followUp(randomUUID(), 'Check the venue schedule');
  const scenario = await customReview(t, async (_projectId, revision, mail, _snapshot, rows) => {
    assert.deepEqual(mail.emailIds, ['M1']);
    checked.push({ revision, rows: rows.map(row => row.id) });
    return new Map(rows.map(row => [row.id, row.label === 'Check the other venue schedule' ? 'rejected' : 'verified']));
  });
  const { f, view, publish, revise, submit, until, read, handoffs, history, sessionId } = scenario;
  correspondence(f);
  const first = await publish([exact, manual]);
  assert.deepEqual(view().conversations[0].card.items.map(row => [row.id, row.available, row.recommended]),
    [[exact.id, true, false], [manual.id, true, false]]);
  const second = await revise(first.revision, [followUp(manual.id, 'Check the other venue schedule'), exact]);
  assert.notEqual(first.revision, second.revision);
  assert.deepEqual(checked, [{ revision: first.revision, rows: [exact.id, manual.id] },
    { revision: second.revision, rows: [manual.id, exact.id] }]);
  assert.throws(() => submit(first.revision, [exact.id]), /card changed/);
  assert.throws(() => submit(second.revision, [manual.id]), /cannot be applied/);
  const readBack = [];
  const correspondenceRead = f.extra.readCorrespondence;
  f.extra.readCorrespondence = input => { readBack.push(input.id); return correspondenceRead(input); };
  submit(second.revision, [exact.id]);
  await until(() => view().conversations[0]?.status === 'done');
  assert.deepEqual(operationNames(f), ['addCorrespondence', 'archive']);
  assert.deepEqual(readBack, [project.id, project.id], 'exact project read before and after write');
  assert.deepEqual(handoffs, []);

  const listing = history.read(historyInput.parse({ limit: 1 }));
  assert.equal(listing.sessions[0].sessionId, sessionId);
  assert.equal(listing.sessions[0].parentThreadId, 'parent');
  const events = [];
  for (let after; ;) {
    const page = read({ after, limit: 2 });
    events.push(...page.events);
    if (page.nextAfter === null) break;
    after = page.nextAfter;
  }
  assert.ok(events.some(row => row.event === 'revised' && row.proposalId === manual.id && row.state === 'corrected' &&
    row.revision === second.revision && row.previousRevision === first.revision));
  assert.deepEqual(events.filter(row => row.event === 'approval' && row.proposalId).map(row => [row.proposalId, row.state]),
    [[manual.id, 'unselected'], [exact.id, 'approved']]);
  assert.ok(events.some(row => row.event === 'outcome' && row.proposalId === exact.id && row.state === 'done'));
  assert.doesNotMatch(JSON.stringify(events), /Private synthetic message|Check the other venue|Repair Café|nia@library/);
});

test('an approved judgment row stays pending in its email thread and holds archive until completion', async t => {
  const { f, deck, view, publish, submit, until, sessionId, handoffs, history, read } = await customReview(t,
    async (_projectId, _revision, _mail, _snapshot, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const blocking = followUp(randomUUID(), 'Check whether the organizer needs an updated schedule', true);
  const separate = followUp(randomUUID(), 'Check the room setup');
  const { revision } = await publish([blocking, separate]);
  assert.deepEqual(handoffs, []);
  submit(revision, [blocking.id]);
  await until(() => view().conversations[0]?.result?.archiveHeld);
  assert.equal(view().conversations[0].result.items[0].status, 'pending');
  assert.equal(view().conversations[0].work, 'follow_up');
  assert.equal(view().conversations[0].status, 'applying');
  assert.equal(view().attentionCount, 0);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].threadId, 'thread');
  assert.ok(handoffs[0].prompt.includes(blocking.id));
  assert.ok(!handoffs[0].prompt.includes(separate.id));
  assert.equal(history.held(scope.accountId, 'M1'), true);
  assert.deepEqual(operationNames(f), []);
  await assert.rejects(deck.completeFollowUp('another-thread', sessionId, 'T1', revision, blocking.id), /review thread/);
  await assert.rejects(deck.completeFollowUp('thread', sessionId, 'T1', randomUUID(), blocking.id), /not pending/);
  await assert.rejects(deck.completeFollowUp('thread', sessionId, 'T1', revision, separate.id), /not pending/);
  assert.deepEqual(await deck.completeFollowUp('thread', sessionId, 'T1', revision, blocking.id), { recorded: true, archiveQueued: true });
  await until(() => view().conversations[0]?.status === 'done');
  assert.deepEqual(operationNames(f), ['archive']);
  assert.equal(history.held(scope.accountId, 'M1'), false);
  assert.deepEqual(read({}).events.filter(row => row.event === 'manual_follow_up').map(row => [row.proposalId, row.state]),
    [[blocking.id, 'pending'], [blocking.id, 'done']]);
});

test('the bound agent can report verified research while checklist execution is still saving', async t => {
  const { f, deck, host, view, publish, submit, until, sessionId, read } = await customReview(t,
    async (_project, _revision, _mail, _source, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const research = followUp(randomUUID(), 'Check the venue availability', true);
  const { revision } = await publish([research]);
  const report = { revision, rowId: research.id, outcome: 'done', summary: 'The venue is available on both requested Saturdays.' };
  host.onSend = async () => {
    assert.equal(view().conversations[0].lane, 'applying');
    await assert.rejects(deck.recordFollowUp('other-thread', sessionId, 'T1', report), /review thread/);
    await assert.rejects(deck.recordFollowUp('thread', sessionId, 'T1', { ...report, rowId: randomUUID() }), /not pending/);
    assert.equal((await deck.recordFollowUp('thread', sessionId, 'T1', report)).recorded, true);
    assert.deepEqual(operationNames(f), []);
  };
  submit(revision, [research.id]);
  await until(() => view().conversations[0]?.lane === 'done');
  assert.equal((await deck.recordFollowUp('thread', sessionId, 'T1', report)).recorded, true);
  await assert.rejects(deck.recordFollowUp('thread', sessionId, 'T1', { ...report, summary: 'A different outcome.' }), /not pending/);
  const row = view().conversations[0];
  assert.equal(row.result.items[0].sentence, report.summary);
  assert.equal(row.result.items[0].followUpOutcome, 'done');
  assert.equal(row.result.archiveState, 'confirmed');
  assert.deepEqual(operationNames(f), ['archive']);
  assert.equal(read({ limit: 100 }).events.filter(row => row.summary === report.summary).length, 1);
});

test('a draft handoff and an interrupted agent stay in Needs you with their distinct outcomes', async t => {
  const { f, deck, host, view, publish, submit, until, sessionId, history } = await customReview(t,
    async (_project, _revision, _mail, _source, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const pending = followUp(randomUUID(), 'Prepare a reply draft', true);
  const research = followUp(randomUUID(), 'Check room accessibility');
  const { revision } = await publish([pending, research, action]);
  const report = { revision, rowId: pending.id, outcome: 'needs_you', summary: 'The reply is prepared in Drafts.',
    nextStep: 'Check the dates and send the reply.' };
  submit(revision, [pending.id, research.id, view().conversations[0].card.items.find(row => row.type === 'action').id]);
  await until(() => view().conversations[0]?.work === 'follow_up');
  assert.equal(view().attentionCount, 0);
  await deck.recordFollowUp('thread', sessionId, 'T1', report);
  assert.equal(view().attentionCount, 1);
  assert.deepEqual(view().conversations[0].attention, { reason: report.summary, nextStep: report.nextStep,
    thread: { state: 'open', threadId: 'thread', role: 'review' } });
  assert.equal(view().conversations[0].markDoneKey, undefined);
  host.busy = false;
  host.failed = true;
  host.pending = ['queued-after-failure'];
  await until(() => view().phase === 'clear');
  const before = view().conversations[0];
  assert.equal(before.lane, 'applying');
  assert.equal(before.work, undefined);
  assert.equal(before.result.items[0].status, 'done');
  assert.match(before.result.items.find(row => row.id === research.id).sentence, /interrupted before it reported/);
  await deck.markDone({ sessionId, conversationId: 'T1', resultKey: before.markDoneKey });
  assert.equal(view().conversations[0].lane, 'done');
  assert.deepEqual(view().conversations[0].result.items, before.result.items);
  assert.equal(history.held(scope.accountId, 'M1'), true);
  assert.deepEqual(operationNames(f), ['addAction']);
});

test('an older pending follow-up can still be confirmed with a fresh archive check', async t => {
  const { f, deck, view, publish, submit, until, sessionId, makeLegacyPending } = await customReview(t,
    async (_project, _revision, _mail, _source, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const row = followUp(randomUUID(), 'Check access', true);
  const { revision } = await publish([row]);
  submit(revision, [row.id]);
  await until(() => view().conversations[0]?.result?.archiveHeld);
  makeLegacyPending();
  assert.equal(view().attentionCount, 1);
  assert.equal(view().conversations[0].lane, 'applying');
  assert.equal((await deck.completeFollowUp('thread', sessionId, 'T1', revision, row.id)).archiveQueued, true);
  await until(() => view().conversations[0].lane === 'done');
  assert.deepEqual(operationNames(f), ['archive']);
});

test('startup restores a legacy pending follow-up and hold for an ended review', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(historyMigration);
    const history = reviewHistory(db);
    const sessionId = randomUUID();
    const revision = randomUUID();
    const item = followUp(randomUUID(), 'Check loading access', true);
    const session = { id: sessionId, mailbox: scope, parentThreadId: 'parent', conversations: [{
      conversationId: 'T1', threadId: 'thread', emailIds: ['M1'], revision, resultArchived: true,
      items: [{ id: item.id, type: 'custom', item }],
      result: { archiveHeld: true, items: [{ id: item.id, status: 'pending' }] },
    }] };
    history.restore(session);
    history.restore(session);
    assert.equal(history.held(scope.accountId, 'M1'), true);
    const report = { revision, rowId: item.id, outcome: 'done', summary: 'Loading access is available.' };
    assert.equal(history.completeDetached('other', sessionId, 'T1', report, false), false);
    assert.equal(history.completeDetached('thread', sessionId, 'T1', report, false), true);
    assert.equal(history.completeDetached('thread', sessionId, 'T1', report, false), true);
    assert.equal(history.held(scope.accountId, 'M1'), false);
    const events = history.read({ sessionId, limit: 100 }).events;
    assert.equal(events.filter(row => row.event === 'opened').length, 1);
    assert.equal(events.filter(row => row.event === 'manual_follow_up' && row.summary === report.summary).length, 1);
  } finally { db.close(); }
});

test('moved mail is count only and waits for a busy BB thread before confirming its archive', async t => {
  const { f, deck, host, view, publish, submit, until, read } = await customReview(t);
  const { revision } = await publish([action]);
  const attempts = [];
  host.archive = async (...args) => { attempts.push(args); return host.busy ? 'busy' : 'archived'; };
  host.moved = true;
  submit(revision, ['i0']);
  await until(() => view().conversations[0]?.chatArchive === 'busy');
  assert.equal(view().counts.moved, 1);
  assert.equal(view().conversations[0].lane, null);
  await deck.wake();
  assert.equal(attempts.length, 1);
  host.busy = false;
  await until(() => view().conversations[0]?.chatArchive === 'archived');
  assert.equal(attempts.length, 2);
  assert.deepEqual(operationNames(f), []);
  assert.ok(read({}).events.some(event => event.event === 'outcome' && event.state === 'moved'));
});

test('a moved chat archive with a lost reply recovers through BB read-back after restart', async t => {
  const sessionId = randomUUID();
  let state = { revision: 0, session: {
    id: sessionId, mailbox: scope, folder: 'Screener', phase: 'clear', round: 1, discovery: { total: 1 },
    cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 },
    conversations: [{ conversationId: 'T1', emailIds: [], startingIds: ['M1'], status: 'moved',
      round: 1, subject: 'Synthetic moved mail', threadId: 'thread', chatArchive: 'checking' }],
  } };
  const deck = decisionDeck({ read: () => structuredClone(state), save: next => { state = structuredClone(next); } }, {
    matches: async (threadId, session, conversationId) => threadId === 'thread' && session === sessionId && conversationId === 'T1',
    state: async () => ({ archived: true, busy: false, pending: [] }),
    archive: () => assert.fail('Review must reconcile an uncertain archive without replaying it'),
    diagnose: () => {},
  });
  t.after(() => deck.dispose());
  await deck.wake();
  const row = deck.view().session.conversations[0];
  assert.equal(row.chatArchive, 'archived');
  assert.equal(row.lane, null);
  assert.equal(deck.view().session.counts.moved, 1);
});

test('a restarted contact write preserves the confirmed action and the interrupted step', async t => {
  const sessionId = randomUUID();
  const requestId = randomUUID();
  let state = { revision: 0, session: {
    id: sessionId, mailbox: scope, folder: 'Screener', phase: 'active', round: 1,
    discovery: { total: 1, slots: [], skim: [], skimOffset: 0 },
    cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 },
    conversations: [{ conversationId: 'T1', threadId: 'thread', subject: 'Synthetic invoice',
      emailIds: ['M1'], status: 'applying', round: 1, apply: { requestId, selected: ['i0', 'i1'], queuedAt: 1, started: true,
        progress: { current: 'i1', items: [
          { id: 'i0', label: 'Add GTD action', type: 'action', status: 'done', sentence: 'Added the action.' },
          { id: 'i1', label: 'Save contact', type: 'contact', status: 'not_run', sentence: 'Not run.' },
        ] } } }],
  } };
  const deck = decisionDeck({ read: () => structuredClone(state), save: next => { state = structuredClone(next); } }, {
    review: { execute: () => assert.fail('An interrupted write must never replay') }, diagnose: () => {},
  });
  t.after(() => deck.dispose());
  await deck.wake();
  const row = deck.view().session.conversations[0];
  assert.equal(row.lane, 'applying');
  assert.equal(row.result.archiveState, 'not_run');
  assert.equal(row.result.items[0].status, 'done');
  assert.match(row.attention.reason, /Save contact was interrupted/);
  assert.equal(row.attention.nextStep, 'Check Fastmail Contacts before trying again.');
});

test('restart can deliver the checkpointed action update without saving the draft again', async t => {
  const sessionId = randomUUID();
  const input = { requestId: randomUUID(), action: { addedBy: randomUUID() }, status: 'in_progress' };
  const delivery = { method: 'changeAction', input, draftId: 'Mdraft' };
  let state = { revision: 0, session: {
    id: sessionId, mailbox: scope, folder: 'Screener', phase: 'active', round: 1,
    discovery: { total: 1, slots: [], skim: [], skimOffset: 0 },
    cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 },
    conversations: [{ conversationId: 'T1', threadId: 'thread', subject: 'Synthetic reply',
      emailIds: ['M1'], status: 'applying', round: 1, apply: { requestId: randomUUID(), selected: ['i0', 'i1'], queuedAt: 1, started: true,
        progress: { current: 'i1', gtdDelivery: delivery, items: [
          { id: 'i0', label: 'Add GTD action', type: 'action', status: 'done', sentence: 'GTD accepted the action.' },
          { id: 'i1', label: 'Save reply draft', type: 'draft', status: 'needs_you', sentence: 'Saved in Fastmail Drafts.' },
        ] } } }],
  } };
  const attempts = [];
  const deck = decisionDeck({ read: () => structuredClone(state), save: next => { state = structuredClone(next); } }, {
    review: {
      deliverGtd: async value => { attempts.push(value); return 'accepted'; },
      execute: () => assert.fail('The checklist and its mail effects cannot replay'),
    }, diagnose: () => {},
  });
  t.after(() => deck.dispose());
  await deck.wake();
  await deck.wake();
  const row = deck.view().session.conversations[0];
  assert.deepEqual(attempts, [delivery]);
  assert.equal(row.result.archiveState, 'not_run');
  assert.equal(row.result.archiveHeld, true);
  assert.match(row.result.items[1].sentence, /draft is saved.*GTD accepted/i);
});

test('switching reviews preserves an archive hold and records later follow-up without writing mail', async t => {
  const { f, deck, view, publish, submit, until, sessionId, history, read } = await customReview(t,
    async (_projectId, _revision, _mail, _snapshot, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const one = followUp(randomUUID(), 'Check catering options', true);
  const two = followUp(randomUUID(), 'Check accessibility options', true);
  const { revision } = await publish([one, two]);
  submit(revision, [one.id, two.id]);
  await until(() => view().conversations[0]?.result?.archiveHeld);
  await deck.start({ ...scope, mailboxId: 'earlier' });
  await until(() => view().id !== sessionId && view().conversations[0]?.status === 'blocked');
  assert.equal(deck.owns(scope.accountId, 'T1', 'M1'), true);
  const confirm = id => deck.completeFollowUp('thread', sessionId, 'T1', revision, id);
  assert.equal((await confirm(one.id)).archiveQueued, false);
  assert.equal(history.held(scope.accountId, 'M1'), true);
  assert.equal((await confirm(two.id)).archiveQueued, false);
  assert.equal(history.held(scope.accountId, 'M1'), false);
  assert.deepEqual(operationNames(f), []);
  assert.ok(read({}).events.some(row => row.operation === 'archive' && row.state === 'manual_review_needed'));
});

test('a started thread stands in only for the earlier review whose original thread is gone', async t => {
  const { f, deck, view, publish, submit, until, sessionId, history, host, helps, open, read } = await customReview(t,
    async (_projectId, _revision, _mail, _snapshot, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const row = followUp(randomUUID(), 'Check catering options', true);
  const { revision } = await publish([row]);
  submit(revision, [row.id]);
  await until(() => view().conversations[0]?.result?.archiveHeld);
  await deck.start({ ...scope, mailboxId: 'earlier' });
  await until(() => view().id !== sessionId && view().conversations[0]?.status === 'blocked');
  const earlier = { sessionId, conversationId: 'T1' };
  const entry = { sessionId: view().id, conversationId: 'T1' };
  assert.deepEqual(history.holder(scope.accountId, ['M1']), { ...earlier, threadId: 'thread' });
  assert.deepEqual(view().conversations[0].attention.thread, { state: 'open', threadId: 'thread', role: 'earlier_review' });
  assert.deepEqual(await open('T1'), { outcome: 'opened', threadId: 'thread', role: 'earlier_review' });

  host.lost = true;
  assert.deepEqual(await open('T1'), { outcome: 'started', threadId: 'help', role: 'help' });
  assert.deepEqual(helps.map(({ entry, holder }) => ({ entry, holder })), [{ entry, holder: earlier }]);
  assert.deepEqual(view().conversations[0].attention.thread, { state: 'open', threadId: 'help', role: 'help' });
  const confirm = (threadId, target, standIn) => deck.completeFollowUp(threadId, target.sessionId, target.conversationId, revision, row.id, standIn);
  await assert.rejects(confirm('help', earlier, false), /review thread/, 'the review thread check still rejects a started thread');
  await assert.rejects(confirm('help', entry, true), /review thread/, 'the started thread has no follow-up authority over its own entry');
  await assert.rejects(confirm('another', earlier, true), /review thread/);
  await assert.rejects(deck.publish('help', card(), { inboxReviewSession: entry.sessionId, inboxReviewConversation: 'T1' }), /active preparation/);
  await assert.rejects(deck.reviewOriginal('help', entry.sessionId, 'T1', 'M1'), /outside the current conversation/);
  await assert.rejects(deck.recordFollowUp('help', earlier.sessionId, 'T1', { revision: randomUUID(), rowId: row.id, outcome: 'done', summary: 'Done.' }, false, true),
    /not pending/);
  assert.equal(history.held(scope.accountId, 'M1'), true);
  assert.equal((await confirm('help', earlier, true)).recorded, true);
  assert.equal(history.held(scope.accountId, 'M1'), false);
  assert.equal(view().conversations[0].attention.reason, 'The earlier review no longer holds this archive.');
  assert.ok(view().conversations[0].recheckKey);
  assert.ok(read({}).events.some(event => event.event === 'manual_follow_up' && event.state === 'done'));
  assert.deepEqual(operationNames(f), [], 'recording the follow-up writes no mail');
});

test('a started thread can settle its own entry’s follow-up only while the review thread is unusable', async t => {
  const { f, deck, view, publish, submit, until, sessionId, host, helps, open } = await customReview(t,
    async (_projectId, _revision, _mail, _snapshot, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const row = followUp(randomUUID(), 'Check loading access', true);
  const { revision } = await publish([row]);
  submit(revision, [row.id]);
  await until(() => view().conversations[0]?.work === 'follow_up');
  await assert.rejects(open('T1'), /not flagged Needs you/);
  Object.assign(host, { busy: false, failed: true });
  await until(() => view().conversations[0]?.attention);
  assert.deepEqual(await open('T1'), { outcome: 'opened', threadId: 'thread', role: 'review' });
  host.lost = true;
  assert.deepEqual(await open('T1'), { outcome: 'started', threadId: 'help', role: 'help' });
  assert.equal(helps[0].holder, undefined);
  for (const text of [revision, row.id, 'inbox_review_complete_follow_up', '"conversationId":"T1"'])
    assert.ok(helps[0].prompt.includes(text), 'the brief names ' + text);
  const confirm = () => deck.completeFollowUp('help', sessionId, 'T1', revision, row.id, true);
  host.lost = false;
  await assert.rejects(confirm(), /review thread/, 'the entry’s own usable thread keeps the follow-up');
  host.lost = true;
  assert.deepEqual(await confirm(), { recorded: true, archiveQueued: true });
  await until(() => view().conversations[0]?.status === 'done');
  assert.deepEqual(operationNames(f), ['archive'], 'the approved archive runs after its usual fresh check');
});

test('a custom GTD action captures into its approved existing target and reads back the exact action', async t => {
  const { f, view, publish, submit, until } = await customReview(t,
    async (_projectId, _revision, _mail, _snapshot, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const id = randomUUID();
  const title = 'Check the loading access';
  const exact = { type: 'custom', id, evidenceIds: ['M1'],
    operation: { kind: 'add_action', target: project, title, context: 'Email', due: '2026-12-12' } };
  const { revision } = await publish([exact, followUp(randomUUID(), 'Check the schedule')]);
  assert.equal(view().conversations[0].card.items[0].action.target.id, project.id);
  submit(revision, [exact.id]);
  await until(() => view().conversations[0]?.status === 'done');
  assert.deepEqual(operationNames(f), ['addAction', 'archive']);
  assert.equal(f.operations[0][1].target.id, project.id);
  assert.deepEqual(f.notes.get(project.id).map(row => row.text), [title + ' 📅 2026-12-12 [[Contexts/Email]]']);
});

test('a completed follow-up leaves archive held while a required GTD command is pending', async t => {
  const { f, deck, view, publish, submit, until, sessionId } = await customReview(t,
    async (_projectId, _revision, _mail, _snapshot, rows) => new Map(rows.map(row => [row.id, 'verified'])));
  const pending = followUp(randomUUID(), 'Check the room setup', true);
  f.outcomes.gtdOutcome = 'pending';
  const { revision } = await publish([action, pending]);
  submit(revision, ['i0', pending.id]);
  await until(() => view().conversations[0]?.result?.archiveHeld);
  await deck.completeFollowUp('thread', sessionId, 'T1', revision, pending.id);
  assert.deepEqual(operationNames(f), ['addAction']);
  assert.equal(view().conversations[0].result.archiveHeld, true);
  assert.equal(f.gtdReads.filter(method => method === 'listActions').length, 1);
  f.outcomes.gtdOutcome = 'applied';
  await until(() => view().conversations[0]?.result?.archiveState === 'confirmed');
  assert.deepEqual(operationNames(f), ['addAction', 'archive']);
  assert.equal(f.gtdReads.filter(method => method === 'listActions').length, 1);
});

for (const scenario of ['save confirmed', 'email changed', 'mailbox switched', 'cancelled']) {
  test('Review waits for one correspondence RPC and checks the archive after ' + scenario, async t => {
    const { f, deck, view, publish, submit, until, history } = await customReview(t);
    const links = correspondence(f);
    const save = f.extra.addCorrespondence;
    const read = f.extra.readCorrespondence;
    const readBack = [];
    const { promise, resolve } = Promise.withResolvers();
    let request;
    f.extra.addCorrespondence = async (input, signal) => {
      f.operations.push(['pending correspondence', input]);
      request = signal;
      await promise;
      signal.throwIfAborted();
      f.operations.pop();
      return save(input);
    };
    f.extra.readCorrespondence = () => { readBack.push(operationNames(f)); return read(); };
    const prepared = await publish([action, { type: 'correspondence', project }]);
    submit(prepared.revision, ['i0', 'i1']);
    await until(() => f.operations.length === 2);
    assert.equal(view().conversations[0].status, 'applying');
    assert.deepEqual(operationNames(f), ['addAction', 'pending correspondence']);
    assert.deepEqual(links, []);
    if (scenario === 'email changed') f.messages.push(f.original('Mnew'));
    if (scenario === 'mailbox switched') await deck.start({ ...scope, mailboxId: 'paperwork' });
    if (scenario === 'cancelled') {
      const stopped = deck.dispose();
      assert.equal(request.aborted, true);
      resolve();
      await stopped;
      assert.equal(view().conversations[0].result.archiveState, 'not_run');
      assert.deepEqual(operationNames(f), ['addAction', 'pending correspondence']);
      assert.deepEqual(links, []);
      return;
    }
    resolve();

    if (scenario === 'save confirmed') {
      await until(() => view().conversations[0]?.status === 'done');
      assert.deepEqual(operationNames(f), ['addAction', 'addCorrespondence', 'archive']);
    } else {
      await until(() => history.held(scope.accountId, 'M1') && (
        scenario === 'mailbox switched' ? view().mailbox.mailboxId === 'paperwork' : view().conversations[0]?.status === 'needs_you'
      ));
      assert.deepEqual(operationNames(f), ['addAction', 'addCorrespondence']);
    }
    assert.deepEqual(readBack.at(-1), ['addAction', 'addCorrespondence']);
    assert.equal(links.length, 1);
  });
}

const reviewSyncOptions = {
  skip: process.env.PA_TEST_REVIEW_SYNC !== '1', timeout: 60_000,
};
for (const mode of ['direct', 'legacy']) {
  test('approved project correspondence through iCloud sync (' + mode + ')', reviewSyncOptions, t => syncCorrespondence(t, mode));
  test('durable GTD commands through iCloud sync (' + mode + ')', reviewSyncOptions, t => syncGtdCommands(t, mode));
  test('archive waits for the approved GTD chain through iCloud sync (' + mode + ')', reviewSyncOptions, t => syncApprovedGtdCommands(t, mode));
}

async function syncCorrespondence(t, mode) {
  const { reviewSyncFixture } = await import('../../icloud/test/review-sync-fixture.mjs');
  for (const scenario of ['ordinary scan', 'idle', 'changed before write']) await t.test(scenario, async subtest => {
    const scanning = scenario === 'ordinary scan';
    const rejected = scenario === 'changed before write';
    const f = fixture();
    const emailUrl = f.messages[0].url;
    const vault = await reviewSyncFixture(subtest, project, emailUrl, { mode, rejectBeforeWrite: rejected });
    const { publish, submit, until, view } = await customReview(subtest, undefined, f);
    const saveFinished = Promise.withResolvers();
    const checkingLink = Promise.withResolvers();
    const releaseReadBack = Promise.withResolvers();
    const inspections = [];
    let request, saveResult;
    f.extra.addCorrespondence = async (input, signal) => {
      request = input;
      try {
        saveResult = await vault.gtd('addCorrespondence', input, signal);
        return saveResult;
      } finally { saveFinished.resolve(); }
    };
    f.extra.readCorrespondence = async (input, signal) => {
      if (saveResult?.state === 'added') {
        checkingLink.resolve();
        await releaseReadBack.promise;
      }
      return vault.gtd('readCorrespondence', input, signal);
    };
    f.extra.inspectReviewCorrespondence = (input, signal) => {
      inspections.push(input.operationId);
      return vault.gtd('inspectReviewCorrespondence', input, signal);
    };
    const item = { type: 'correspondence', project };
    const ready = await publish([item]);
    if (scanning) await vault.holdScan();
    submit(ready.revision, ['i0']);
    const finished = () => ['done', 'needs_you'].includes(view().conversations[0]?.status);
    try {
      await saveFinished.promise;
      assert.equal(saveResult?.state, rejected ? 'not_saved' : 'added', JSON.stringify([saveResult, vault.logs()]));
      assert.match(request.operationId, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      assert.deepEqual(vault.saves.map(save => save.operationId), [request.operationId]);
      assert.equal(saveResult.operationId, request.operationId);
      const evidence = await vault.evidence(request.operationId);
      if (rejected) {
        assert.equal(saveResult.reason, 'changed');
        assert.equal(evidence.receipt, null);
        assert.equal(await vault.canonical(), vault.note + 'Concurrent edit.\n');
        await until(finished, 50);
        assert.equal(view().conversations[0].status, 'needs_you');
        assert.deepEqual(operationNames(f), []);
        assert.deepEqual(inspections, []);
        const { result } = view().conversations[0];
        assert.equal(result.archiveState, 'not_run');
        assert.equal(result.items[0].diagnostic.operationId, request.operationId);
        return;
      }
      await checkingLink.promise;
      assert.equal(view().conversations[0].status, 'applying');
      assert.deepEqual(operationNames(f), []);
      const text = await vault.logical();
      const noteHash = text => createHash('sha256').update(text).digest('hex');
      assert.equal(text, vault.note + '\n## Active conversations\n\n- [Loading entrance](<' + emailUrl + '>)\n');
      assert.equal(evidence.receipt, 'saved_locally_pending_sync');
      assert.equal(evidence.hash, noteHash(text));
      assert.equal(evidence.receiptHash, evidence.hash);
      assert.equal(evidence.receiptPreviousHash, noteHash(vault.note));
      assert.deepEqual(vault.commits.map(commit => commit.operationId), mode === 'legacy' ? [request.operationId] : []);
      assert.equal(await vault.canonical(), scanning && mode === 'legacy' ? vault.note : text);
      if (scanning) {
        const { source, id } = project;
        const unrelated = { source, id, url: f.original('M2', 'T2').url, operationId: randomUUID() };
        assert.equal(await vault.gtd('inspectReviewCorrespondence', unrelated), 'receipt_missing');
      }
      releaseReadBack.resolve();
      await until(finished, 50);
      assert.equal(view().conversations[0].status, 'done', JSON.stringify(view().conversations[0].result));
      assert.deepEqual(operationNames(f), ['archive']);
      assert.deepEqual(inspections, []);
      if (scanning) assert.equal((await vault.status()).mirrors[0].filesystem, vault.scanningFilesystem);
      assert.doesNotMatch(vault.logs(), /invalid_path|Loading entrance|T1.M1/);
    } finally { releaseReadBack.resolve(); }
  });
}

function newProjectText(areaId) {
  return '---\narea: ' + JSON.stringify(areaId) + '\n---\n\n## relationships\n\n| Person | Role |\n| --- | --- |\n';
}

function actionVersions(base, title) {
  const added = base + '\n## TODO\n\n- [ ] ' + title + '\n';
  const edited = added.replace('[ ]', '[/]') + '\n';
  return [added, edited];
}

async function assertGtdSaves(vault, mode, path, requests, previous, versions) {
  const noteHash = text => createHash('sha256').update(text).digest('hex');
  assert.deepEqual(vault.changes.map(change => change.requestId), requests.map(request => request.requestId));
  const operationIds = requests.map(({ requestId }) => {
    const id = vault.operationId(requestId);
    assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.notEqual(id, requestId);
    return id;
  });
  assert.equal(new Set(operationIds).size, operationIds.length);
  assert.deepEqual(vault.commits.map(commit => commit.operationId), mode === 'legacy' ? operationIds : []);
  assert.equal(await vault.logical(path), versions.at(-1));
  for (const [index, operationId] of operationIds.entries()) {
    const evidence = await vault.evidence(operationId, path);
    assert.equal(evidence.hash, noteHash(versions.at(-1)));
    assert.equal(evidence.receipt, 'saved_locally_pending_sync');
    assert.equal(evidence.receiptHash, noteHash(versions[index]));
    assert.equal(evidence.receiptPreviousHash, previous === null ? null : noteHash(previous));
    previous = versions[index];
  }
}

async function syncGtdCommands(t, mode) {
  const { reviewSyncFixture } = await import('../../icloud/test/review-sync-fixture.mjs');
  for (const scenario of ['idle', 'held', 'scan starts after inventory']) await t.test(scenario, async subtest => {
    const areaId = 'Life/Areas/School.md';
    const vault = await reviewSyncFixture(subtest, project, fixture().messages[0].url, { mode, areaId });
    const projectId = 'Life/Projects/Open the reading club.md';
    const create = { requestId: randomUUID(), area: { source: project.source, id: areaId },
      projectId, name: 'Open the reading club' };
    const held = scenario === 'held';
    // Already-guarded inventory defers project creation, while actions can
    // still reach the overlay on an existing project.
    const createDeferred = mode === 'legacy' && held;
    const pending = createDeferred ? project.id : projectId;
    if (held) await vault.holdScan();
    if (scenario === 'scan starts after inventory') {
      vault.hooks.beforeNoteChange = input => input.change.kind === 'create' ? vault.holdScan() : undefined;
    }
    assert.equal(await vault.gtd('requestProjectCreation', create), 'accepted');
    const add = { requestId: randomUUID(), target: { kind: 'project', source: project.source, id: pending },
      text: 'Check the schedule', ...(createDeferred ? {} : { afterProject: create.requestId }) };
    const edit = { requestId: randomUUID(), action: { addedBy: add.requestId }, status: 'in_progress' };
    assert.equal(await vault.gtd('addAction', add), 'accepted');
    assert.equal(await vault.gtd('changeAction', edit), 'accepted');
    await vault.drain();
    assert.equal(await vault.gtd('mutationOutcome', { requestId: create.requestId }), createDeferred ? 'pending' : 'applied', vault.logs());
    for (const { requestId } of [add, edit]) assert.equal(await vault.gtd('mutationOutcome', { requestId }), 'applied', vault.logs());
    const created = newProjectText(areaId);
    const base = createDeferred ? vault.note : created;
    const [added, edited] = actionVersions(base, add.text);
    if (createDeferred) {
      await assertGtdSaves(vault, mode, pending, [add, edit], base, [added, edited]);
      assert.equal(await vault.canonical(), vault.note);
      await vault.releaseScan();
      await vault.scanAgain();
      vault.retry();
      await vault.drain();
      assert.equal(await vault.gtd('mutationOutcome', { requestId: create.requestId }), 'applied', vault.logs());
      await vault.scanAgain();
      assert.equal(await vault.canonical(pending), edited);
      assert.equal(await vault.canonical(projectId), created);
    } else {
      await assertGtdSaves(vault, mode, pending, [create, add, edit], null, [created, added, edited]);
      if (mode === 'legacy' && scenario !== 'idle') {
        await assert.rejects(vault.canonical(pending), { code: 'ENOENT' });
        await vault.releaseScan();
      }
      if (mode === 'legacy') await vault.scanAgain();
      assert.equal(await vault.canonical(pending), edited);
      assert.equal(await vault.gtd('addAction', add), 'accepted');
      await vault.drain();
      assert.equal(vault.changes.length, 3);
    }
  });
}

async function syncApprovedGtdCommands(t, mode) {
  const { reviewSyncFixture } = await import('../../icloud/test/review-sync-fixture.mjs');
  const f = fixture();
  const vault = await reviewSyncFixture(t, project, f.messages[0].url, { mode, areaId: area.id });
  const cc = ['coordinator@example.org'];
  const envelope = { mode: 'explicit_cc', from: 'organizer@example.org', to: [f.outcomes.sender], cc };
  const receipt = f.original('Mdraft');
  f.extra.prepareReplyDraft = () => ({ state: 'ready', envelope, proof: digest(envelope) });
  f.extra.saveReplyDraft = input => {
    f.operations.push(['saveReplyDraft', input]);
    f.messages.push({ ...receipt, text: draft.body });
    return 'accepted';
  };
  f.extra.inspectReplyDraft = () => ({ state: 'confirmed', draft: { emailId: 'Mdraft', threadId: 'T1', url: receipt.url } });
  const methods = ['requestProjectCreation', 'addAction', 'changeAction'];
  const requests = [];
  for (const method of methods) f.extra[method] = async (input, signal) => {
    assert.equal(await vault.gtd(method, input, signal), 'accepted');
    requests.push(input);
    return 'accepted';
  };
  f.extra.mutationOutcome = (input, signal) => vault.gtd('mutationOutcome', input, signal);
  const title = 'Check the schedule';
  const source = await f.review.readMail(target);
  const rows = await f.review.prepare(target, source, card([create, {
    type: 'action', title, target: project, archiveAfterGtd: 'applied',
  }, { ...draft, cc, archiveAfterGtd: 'applied' }]));
  assert.ok(rows.every(row => row.available));
  const approval = randomUUID();
  let progress;
  const run = () => f.review.execute(target, source, rows, new AbortController().signal, undefined, undefined, undefined,
    { approval, resume: progress, checkpoint: next => { progress = structuredClone(next); } });
  if (mode === 'direct') await vault.holdScan();
  assert.deepEqual(await run(), { retry: true });
  assert.deepEqual(operationNames(f), ['saveReplyDraft']);
  assert.equal(requests.length, 3);
  const [projectRequest, add, edit] = requests;
  assert.equal(projectRequest.projectId, create.expectedId);
  assert.equal(add.afterProject, projectRequest.requestId);
  assert.equal(edit.action.addedBy, add.requestId);

  const created = newProjectText(area.id);
  const [added, edited] = actionVersions(created, title);
  const beforeEdit = Promise.withResolvers(), releaseEdit = Promise.withResolvers();
  vault.hooks.beforeNoteChange = async input => {
    if (mode === 'legacy' && input.requestId === projectRequest.requestId) await vault.holdScan();
    if (input.requestId === edit.requestId) {
      beforeEdit.resolve();
      await releaseEdit.promise;
    }
  };
  const draining = vault.drain();
  try {
    await Promise.race([beforeEdit.promise, draining.then(() => assert.fail('The edit never reached Obsidian'))]);
    for (const { requestId } of [projectRequest, add]) assert.equal(await vault.gtd('mutationOutcome', { requestId }), 'applied');
    assert.equal(await vault.gtd('mutationOutcome', { requestId: edit.requestId }), 'pending');
    assert.equal(await vault.logical(create.expectedId), added);
    assert.deepEqual(await run(), { retry: true });
    assert.deepEqual(operationNames(f), ['saveReplyDraft']);
  } finally {
    releaseEdit.resolve();
    await draining;
  }
  assert.equal(await vault.gtd('mutationOutcome', { requestId: edit.requestId }), 'applied');
  await assertGtdSaves(vault, mode, create.expectedId, requests, null, [created, added, edited]);
  if (mode === 'legacy') await assert.rejects(vault.canonical(create.expectedId), { code: 'ENOENT' });
  else assert.equal(await vault.canonical(create.expectedId), edited);
  assert.equal((await run()).result.archiveState, 'confirmed');
  assert.deepEqual(operationNames(f), ['saveReplyDraft', 'archive']);
  assert.equal(requests.length, 3);
}

test('an uncertain project save can finish by exact link read-back', async t => {
  const { f, view, publish, submit, until } = await customReview(t);
  const links = correspondence(f);
  const save = f.extra.addCorrespondence;
  f.extra.addCorrespondence = input => { save(input); return { state: 'uncertain', operationId: input.operationId }; };
  f.extra.inspectReviewCorrespondence = input => {
    assert.equal(input.operationId, f.operations[0][1].operationId);
    return links.some(link => link.url === input.url) ? 'linked' : 'receipt_missing';
  };
  const prepared = await publish([{ type: 'correspondence', project }]);
  submit(prepared.revision, ['i0']);
  await until(() => view().conversations[0]?.status === 'done');
  assert.deepEqual(operationNames(f), ['addCorrespondence', 'archive']);
});

test('correspondence failures retain bounded boundary codes and the original operation ID', async t => {
  const link = { type: 'correspondence', project };
  const marker = 'PRIVATE-SYNTHETIC-ACCOUNT-RESPONSE';
  const tests = [
    ['mail verification', () => ({ code: 'mail_unverified', mailStatus: 'account_mismatch', nextAction: marker }),
      'provider_verification', 'account_mismatch', 'not_saved'],
    ['project read', ({ operationId }) => ({ state: 'not_saved', operationId,
      failure: { stage: 'project_read', code: 'source_unavailable' }, nextAction: marker }),
      'project_read', 'source_unavailable', 'not_saved'],
    ['save version conflict', ({ operationId }) => ({ state: 'not_saved', operationId, reason: 'changed' }),
      'obsidian_save', 'changed', 'not_saved'],
    ['ambiguous save', ({ operationId }) => ({ state: 'uncertain', operationId,
      failure: { stage: 'obsidian_save', code: 'transport_error' }, nextAction: marker }),
      'obsidian_save', 'transport_error', 'unconfirmed'],
    ['ambiguous busy save', ({ operationId }) => ({ state: 'uncertain', operationId, reason: 'busy' }),
      'obsidian_save', 'busy', 'unconfirmed'],
    ['GTD RPC rejected input', () => { throw new experimental_PluginRpcCallError({
      code: 'invalid_input', message: marker, issues: [{ message: marker }],
    }); }, 'gtd_add', 'invalid_input', 'not_saved'],
    ['GTD RPC lost reply', () => { throw new experimental_PluginRpcCallError({
      code: 'transport_error', message: marker, serverCode: marker,
    }); }, 'gtd_add', 'transport_error', 'unconfirmed'],
    ['reply has a different operation ID', () => ({ state: 'added', operationId: randomUUID() }),
      'gtd_add', 'receipt_mismatch', 'unconfirmed'],
    ['provider status contains private data', () => ({ code: 'mail_unverified', mailStatus: marker }),
      'provider_verification', 'mail_unverified', 'not_saved'],
    ['save reports success, link absent', ({ operationId }) => ({ state: 'added', operationId }),
      'gtd_read_back', 'link_missing', 'unconfirmed'],
  ];
  for (const [name, respond, stage, code, outcome] of tests) await t.test(name, async () => {
    const f = fixture();
    correspondence(f);
    f.extra.addCorrespondence = input => {
      f.operations.push(['addCorrespondence', input]);
      return respond(input);
    };
    const { view, publish, submit, until, read } = await customReview(t, undefined, f);
    const prepared = await publish([link]);
    assert.equal(prepared.items[0].available, true);
    submit(prepared.revision, ['i0']);
    await until(() => view().conversations[0]?.status === 'needs_you');
    assert.deepEqual(operationNames(f), ['addCorrespondence']);
    const { operationId } = f.operations[0][1];
    const diagnostic = { stage, code, operationId, outcome };
    const { result } = view().conversations[0];
    assert.equal(result.archiveState, 'not_run');
    assert.equal(result.archiveHeld, true);
    assert.deepEqual(result.items[0].diagnostic, diagnostic);
    const history = read({ limit: 100 });
    assert.ok(history.events.some(event => JSON.stringify(event.diagnostic) === JSON.stringify(diagnostic)));
    assert.ok(f.diagnostics.some(fields => JSON.stringify(fields).includes(operationId)));
    assert.ok(!JSON.stringify([result, f.diagnostics, history]).includes(marker));
  });
});

test('Mark done records manual handling independently of BB archive and preserves original effects', async t => {
  const { f, deck, host, diagnostics, view, publish, submit, until, read, sessionId } = await customReview(t);
  correspondence(f);
  f.extra.addCorrespondence = input => {
    f.operations.push(['addCorrespondence', input]);
    return { state: 'uncertain', operationId: input.operationId };
  };
  const card = await publish([{ type: 'correspondence', project }]);
  submit(card.revision, ['i0']);
  await until(() => view().phase === 'clear');
  const before = view().conversations[0];
  assert.equal(before.status, 'needs_you');
  assert.equal(before.lane, 'applying');
  assert.ok(before.attention);
  assert.equal(before.result.archiveState, 'not_run');
  const mark = { sessionId, conversationId: 'T1', resultKey: before.markDoneKey };
  const originalEvents = read({ limit: 100 }).events;
  host.archive = async () => assert.fail('Mark done leaves the BB conversation open');
  await assert.rejects(deck.markDone({ ...mark, resultKey: '0'.repeat(64) }), /result changed/);
  await assert.rejects(deck.markDone({ ...mark, sessionId: randomUUID() }), /review changed/);
  const [success, repeat] = await Promise.all([deck.markDone(mark), deck.markDone(mark)]);
  assert.deepEqual(success, repeat);
  assert.equal(success.outcome, 'done');
  assert.equal((await deck.markDone(mark)).outcome, 'done');
  assert.deepEqual(diagnostics, []);
  const done = view().conversations[0];
  assert.equal(done.status, 'done');
  assert.equal(done.markDoneKey, undefined);
  assert.equal(done.lane, 'done');
  assert.match(done.archiveResultKey, /^[a-f0-9]{64}$/);
  assert.deepEqual(done.result, { ...before.result, status: 'done', markedDoneAt: done.result.markedDoneAt });
  assert.ok(done.result.markedDoneAt);
  const events = read({ limit: 100 }).events;
  assert.deepEqual(events.slice(0, -1), originalEvents);
  assert.equal(events.at(-1).event, 'marked_done');
  assert.equal(events.at(-1).archiveState, 'not_run');
  assert.deepEqual(operationNames(f), ['addCorrespondence']);
  await deck.start(scope);
  await until(() => view().phase === 'clear');
  assert.deepEqual(view().conversations[0], done);
  assert.deepEqual(operationNames(f), ['addCorrespondence']);
});

test('archiving a result preserves its original outcomes and coalesces exact retries', async t => {
  const { f, deck, host, diagnostics, view, publish, submit, until, read, sessionId } = await customReview(t);
  correspondence(f);
  f.extra.addCorrespondence = input => {
    f.operations.push(['addCorrespondence', input]);
    return { state: 'uncertain', operationId: input.operationId };
  };
  const card = await publish([{ type: 'correspondence', project }]);
  submit(card.revision, ['i0']);
  await until(() => view().phase === 'clear');
  const needs = view().conversations[0];
  assert.equal(needs.archiveResultKey, undefined);
  await deck.markDone({ sessionId, conversationId: 'T1', resultKey: needs.markDoneKey });
  const before = view().conversations[0];
  const { counts } = view();
  const input = { sessionId, conversationId: 'T1', resultKey: before.archiveResultKey };
  const events = read({ limit: 100 }).events;
  const attempts = [];
  host.archive = async (...args) => {
    attempts.push(args);
    if (attempts.length === 1) return 'dependent';
    if (attempts.length === 2) throw new Error('PRIVATE-SYNTHETIC-BB-ERROR');
    return 'archived';
  };
  await assert.rejects(deck.archiveResult({ ...input, resultKey: '0'.repeat(64) }), /result changed/);
  await assert.rejects(deck.archiveResult({ ...input, sessionId: randomUUID() }), /review changed/);
  assert.deepEqual(attempts, []);
  assert.equal((await deck.archiveResult(input)).outcome, 'dependent');
  assert.equal((await deck.archiveResult(input)).outcome, 'unconfirmed');
  assert.deepEqual(view().conversations[0], before);
  assert.deepEqual(read({ limit: 100 }).events, events);
  assert.deepEqual(diagnostics, [['review_thread_archive', 'dependent'], ['review_thread_archive', 'unconfirmed']]);
  const first = deck.archiveResult(input);
  const repeat = deck.archiveResult(input);
  for (const result of await Promise.all([first, repeat, deck.archiveResult(input)]))
    assert.equal(result.outcome, 'archived');
  assert.equal((await deck.archiveResult(input)).outcome, 'archived');
  assert.deepEqual(attempts, Array(3).fill(['thread', sessionId, 'T1']));
  const after = view().conversations[0];
  assert.equal(after.resultArchived, true);
  assert.equal(after.archiveResultKey, undefined);
  assert.equal(after.markDoneKey, undefined);
  assert.equal(after.status, 'done');
  assert.equal(after.lane, null);
  assert.equal(after.chatArchive, 'archived');
  assert.deepEqual(after.result, before.result);
  assert.deepEqual(view().counts, counts);
  const history = read({ limit: 100 }).events;
  assert.deepEqual(history.slice(0, -2), events);
  const archived = history.at(-2);
  assert.equal(archived.event, 'result_archived');
  assert.equal(archived.state, 'done');
  assert.equal(archived.archiveState, 'not_run');
  assert.equal(history.at(-1).event, 'chat_archive');
  assert.deepEqual(operationNames(f), ['addCorrespondence']);
  await deck.start(scope);
  await until(() => view().phase === 'clear');
  assert.deepEqual(view().conversations[0], after);
});

test('threadless Done entries archive and legacy hidden results stay count only', async t => {
  const sessionId = randomUUID();
  let state = { revision: 0, session: {
    id: sessionId, mailbox: scope, folder: 'Screener', phase: 'clear', round: 1, discovery: { total: 1 },
    cleanup: { archived: 2, archives: [
      { emailId: 'M2', subject: 'Synthetic pitch', resultArchived: true }, { emailId: 'M3', subject: 'Other pitch' },
    ], ambiguous: 0, blocked: 0, uncertain: 0 },
    conversations: [
      { conversationId: 'T1', emailIds: ['M1'], status: 'done', round: 1, subject: 'Handled manually' },
      { conversationId: 'T2', emailIds: [], startingIds: ['M2'], status: 'moved', round: 1, subject: 'Moved mail', resultArchived: true },
      { conversationId: 'T3', emailIds: ['M3'], status: 'needs_you', round: 1, subject: 'Legacy hidden failure', resultArchived: true },
    ],
  } };
  const db = new DatabaseSync(':memory:');
  db.exec(historyMigration);
  const history = reviewHistory(db);
  history.record(null, state.session);
  const deck = decisionDeck({
    read: () => structuredClone(state),
    save(next) { history.record(state.session, next.session); state = structuredClone(next); },
  }, { archive: () => assert.fail('Threadless results must not call BB thread archive') });
  t.after(async () => { await deck.dispose(); db.close(); });
  const before = deck.view().session;
  const results = [
    { sessionId, conversationId: 'T1', resultKey: before.conversations[0].archiveResultKey },
  ];
  for (const input of results) {
    assert.equal((await deck.archiveResult(input)).outcome, 'archived');
    assert.equal((await deck.archiveResult(input)).outcome, 'archived');
  }
  const after = deck.view().session;
  assert.deepEqual(after.conversations.map(row => row.lane), [null, null, null]);
  assert.equal(after.conversations[0].resultArchived, true);
  assert.equal(after.cleanup.archives[0].resultArchived, true);
  assert.deepEqual(after.cleanup.archives[1], before.cleanup.archives[1]);
  assert.equal(after.cleanup.archived, before.cleanup.archived);
  assert.deepEqual(after.counts, before.counts);
  const archived = history.read({ sessionId, limit: 100 }).events.filter(event => event.event === 'result_archived');
  assert.deepEqual(archived.map(({ state, archiveState, messageIds }) => [state, archiveState, messageIds]),
    [['done', 'confirmed', ['M2']], ['moved', undefined, ['M2']], ['needs_you', undefined, ['M3']], ['done', undefined, ['M1']]]);
});

for (const busy of [false, true]) test(`a correspondence failure reopens with a new action after ${busy ? 'a busy write check' : 'receipt settlement'}`, async t => {
  const f = fixture();
  f.messages[0].subject = 'Synthetic\tinvoice';
  const { view, publish, revise, submit, until, read, history } = await customReview(t, undefined, f);
  const link = { type: 'correspondence', project };
  const payment = { ...action, title: 'Pay the synthetic invoice', recommended: false };
  const links = correspondence(f);
  const save = f.extra.addCorrespondence;
  f.extra.addCorrespondence = input => {
    f.operations.push(['addCorrespondence', input]);
    return busy ? { state: 'not_saved', operationId: input.operationId, reason: 'busy' }
      : { state: 'uncertain', operationId: input.operationId };
  };
  const first = await publish([action, link]);
  submit(first.revision, ['i0', 'i1']);
  await until(() => view().phase === 'clear');
  assert.equal(view().conversations[0].status, 'needs_you');
  assert.equal(f.operations[1][1].title, 'Synthetic invoice');
  assert.deepEqual(links, []);
  assert.equal(history.held(scope.accountId, 'M1'), true);
  const attempts = ['addCorrespondence'];
  const failedOperationId = f.operations.at(-1)[1].operationId;
  if (busy) assert.match(view().conversations[0].result.sentence, /mirror stayed busy/);
  await assert.rejects(revise(randomUUID(), [payment, link]), /revision is out of date/);

  let receipt = 'receipt_missing';
  f.extra.inspectReviewCorrespondence = input => {
    assert.deepEqual(input, { source: project.source, id: project.id, url: f.messages[0].url, operationId: failedOperationId });
    return receipt;
  };
  if (!busy) {
    await assert.rejects(revise(first.revision, [payment, link]), /no matching save receipt/);
    receipt = 'not_saved';
  }
  assert.deepEqual(operationNames(f), ['addAction', ...attempts]);
  await assert.rejects(revise(first.revision, [payment]), /Keep the previously approved project link/);
  const next = await revise(first.revision, [payment, link]);
  assert.equal(view().current, 'T1');
  assert.equal(history.held(scope.accountId, 'M1'), true);
  assert.throws(() => submit(next.revision, ['i0']), /Select the previously approved project link/);
  assert.deepEqual(operationNames(f), ['addAction', ...attempts]);
  f.extra.addCorrespondence = save;
  submit(next.revision, ['i0', 'i1']);
  await until(() => view().conversations[0]?.status === 'done');
  assert.deepEqual(operationNames(f), ['addAction', ...attempts, 'addAction', 'addCorrespondence', 'archive']);
  assert.notEqual(failedOperationId, f.operations.at(-2)[1].operationId);
  assert.equal(f.notes.get(project.id).length, 2);
  assert.equal(links.length, 1);
  assert.equal(history.held(scope.accountId, 'M1'), false);
  assert.ok(read({ limit: 100 }).events.some(event => event.diagnostic?.operationId === failedOperationId));
  await assert.rejects(revise(next.revision, [payment]), /not in a state that can be revised/);
});

test('older failed correspondence can recover by exact link read-back without replay', async t => {
  const { f, view, publish, revise, submit, until, makeLegacy } = await customReview(t);
  const link = { type: 'correspondence', project };
  const links = correspondence(f);
  const read = f.extra.readCorrespondence;
  let unavailable = false;
  f.extra.readCorrespondence = input => {
    if (unavailable) throw new Error('Private synthetic response');
    return read(input);
  };
  const save = f.extra.addCorrespondence;
  f.extra.addCorrespondence = input => { const result = save(input); unavailable = true; return result; };
  const first = await publish([link]);
  submit(first.revision, ['i0']);
  await until(() => view().phase === 'clear');
  makeLegacy();
  f.extra.inspectReviewCorrespondence = input => {
    assert.equal(input.operationId, undefined);
    return links.some(link => link.url === input.url) ? 'linked' : 'receipt_missing';
  };
  unavailable = false;
  const next = await revise(first.revision, [action, link]);
  assert.equal(next.items[1].available, false);
  assert.deepEqual(operationNames(f), ['addCorrespondence']);
  submit(next.revision, ['i0']);
  await until(() => view().conversations[0]?.status === 'done');
  assert.deepEqual(operationNames(f), ['addCorrespondence', 'addAction', 'archive']);
});

test('authoritative GTD action and save-before-archive approval through iCloud sync', {
  skip: process.env.PA_TEST_REVIEW_SYNC !== '1', timeout: 60_000,
}, async t => {
  const { reviewSyncFixture } = await import('../../icloud/test/review-sync-fixture.mjs');
  const f = fixture();
  const vault = await reviewSyncFixture(t, project, f.messages[0].url, { mode: 'direct', areaId: area.id, cohort: true });
  const seeded = await vault.syncCohort();
  assert.equal(seeded.exitCode, 0, seeded.stdout);
  const human = vault.note.replace('Buy paint', 'Buy a roller');
  await vault.writeReplica(human);
  await vault.scanAgain();
  assert.equal((await vault.syncCohort()).exitCode, 0);
  assert.deepEqual(await vault.gtd('readNextAction', { source: project.source, id: project.id }),
    { text: 'Buy a roller [[Contexts/Errands]]' });

  let withhold = true;
  let dropped;
  const replays = [];
  vault.hooks.beforeSectionWrite = input => {
    if (withhold) {
      dropped = input;
      throw new Error('Synthetic outage before Obsidian dispatch');
    }
  };
  vault.hooks.beforeLocalReplay = input => {
    replays.push(input);
    assert.deepEqual(input, { ...dropped, type: 'section' });
  };
  const delivered = new Map();
  for (const method of ['addAction', 'changeAction']) f.extra[method] = async input => {
    delivered.set(method, input);
    f.operations.push([method, input]);
    return vault.gtd(method, input);
  };
  f.extra.mutationOutcome = input => vault.gtd('mutationOutcome', input);
  const cc = ['coordinator@example.org'];
  const envelope = { mode: 'explicit_cc', from: 'organizer@example.org', to: [f.outcomes.sender], cc };
  const receipt = f.original('Mdraft');
  f.extra.prepareReplyDraft = () => ({ state: 'ready', envelope, proof: digest(envelope) });
  f.extra.saveReplyDraft = input => {
    f.operations.push(['saveReplyDraft', input]);
    f.messages.push({ ...receipt, text: draft.body });
    return 'accepted';
  };
  f.extra.inspectReplyDraft = () => ({ state: 'confirmed', draft: { emailId: 'Mdraft', threadId: 'T1', url: receipt.url } });
  const source = await f.review.readMail(target);
  const rows = await f.review.prepare(target, source, card([{ ...action, context: 'Errands' }, { ...draft, cc, archiveAfterGtd: 'applied' }]));
  const approval = randomUUID();
  let progress;
  const run = () => f.review.execute(target, source, rows, new AbortController().signal, undefined, undefined, undefined,
    { approval, resume: progress, checkpoint: next => { progress = structuredClone(next); } });
  assert.deepEqual(await run(), { retry: true });
  await vault.drain();
  const { requestId } = delivered.get('addAction');
  assert.equal(await vault.gtd('mutationCommitState', { requestId }), 'committed');
  assert.equal(await vault.gtd('mutationOutcome', { requestId }), 'pending');
  assert.deepEqual(await run(), { retry: true });
  assert.deepEqual(operationNames(f), ['addAction', 'saveReplyDraft', 'changeAction']);
  assert.equal(await vault.canonical(), human);
  assert.equal((await vault.evidence(dropped.operationId)).receipt, null);
  assert.equal(await vault.gtd('addAction', delivered.get('addAction')), 'accepted');

  withhold = false;
  vault.retry();
  await vault.drain();
  assert.equal(await vault.gtd('mutationOutcome', { requestId }), 'applied');
  assert.equal(await vault.gtd('mutationOutcome', { requestId: delivered.get('changeAction').requestId }), 'applied');
  assert.equal(replays.length, 1);
  assert.equal((await vault.evidence(dropped.operationId)).receipt, 'saved_locally_pending_sync');
  assert.equal((await run()).result.archiveState, 'confirmed');
  assert.deepEqual(operationNames(f), ['addAction', 'saveReplyDraft', 'changeAction', 'archive']);
  const { noteOperationId } = await import('../../gtd/core/operation-id.ts');
  const fileLink = { source: project.source, id: project.id, url: f.messages[0].url, title: 'Generated conversation', operationId: noteOperationId() };
  vault.hooks.beforeLinkSave = () => { throw new Error('Synthetic outage before link dispatch'); };
  assert.equal((await vault.gtd('addCorrespondence', fileLink)).state, 'uncertain');
  assert.equal(await vault.gtd('inspectReviewCorrespondence', { source: fileLink.source, id: fileLink.id,
    url: fileLink.url, operationId: fileLink.operationId }), 'receipt_missing');
  assert.equal((await vault.gtd('addCorrespondence', fileLink)).state, 'uncertain');
  assert.equal(await vault.gtd('inspectReviewCorrespondence', { source: fileLink.source, id: fileLink.id,
    url: fileLink.url + '-different', operationId: fileLink.operationId }), 'unavailable');
  vault.hooks.beforeLinkSave = undefined;
  vault.hooks.beforeLocalReplay = input => assert.equal(input.type, 'add_link');
  assert.equal((await vault.syncCohort()).exitCode, 0);
  assert.equal((await vault.evidence(fileLink.operationId)).receipt, 'saved_locally_pending_sync');
  assert.equal((await vault.gtd('addCorrespondence', fileLink)).state, 'added');
  assert.equal(await vault.gtd('inspectReviewCorrespondence', { source: fileLink.source, id: fileLink.id,
    url: fileLink.url, operationId: fileLink.operationId }), 'linked');
  const saved = await vault.canonical();
  assert.match(saved, /\[\/\] Confirm arrival and loading entrance/);
  assert.match(saved, /\[ \] Buy a roller/);
  assert.match(saved, /Keep this paragraph/);
  assert.match(saved, /Generated conversation/);
  await vault.scanAgain();
  assert.equal(await vault.readReplica(), saved);
  const conflict = saved.replace('Buy a roller', 'Buy a brush');
  await vault.writeConflict(conflict);
  const held = await vault.syncCohort();
  assert.equal(JSON.parse(held.stdout).state, 'conflict');
  assert.equal(await vault.canonical(), saved);
  assert.equal(await vault.readConflict(), conflict);
});
