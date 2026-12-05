import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck } from '../deck.ts';
import { deckRpc, proposal, submission } from '../deck-contract.ts';
import { reviewExecution } from '../review-execution.ts';
import { reviewDiagnostics } from '../review-diagnostics.ts';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reference = (kind, title) => {
  const id = (kind === 'area' ? 'Life/Areas/' : 'Life/Projects/') + title + '.md';
  return { kind, source: 'vault', id, title, href: '/plugins/gtd/' + kind + 's/' + Buffer.from(JSON.stringify(['vault', id])).toString('base64url') };
};
const area = reference('area', 'Community events');
const project = reference('project', 'Organize the Repair Café');
const create = { title: 'Find a summer venue', expectedId: 'Life/Projects/Find a summer venue.md' };
const action = { title: 'Confirm arrival and loading entrance', destination: 'project', context: 'Email', due: '2026-12-12' };
const draft = { title: 'Confirm details with Nia', body: 'Hi Nia, volunteers will arrive at 9:30.' };
const scope = { accountId: 'u12345678', mailboxId: 'screener', order: 'oldest', lookAhead: 1 };
const target = { ...scope, conversationId: 'T1', emailIds: ['M1'], anchorId: 'M1' };
const card = (details = {}) => proposal.parse({
  context: 'The project note confirms the volunteers arrive at 9:30.', area, project, action,
  sender: { address: 'nia@library.example', name: 'Nia Patel' }, defaults: ['action'], ...details,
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
  const outcomes = { failCapture: false, failDraft: false, failReadBack: false, addReplyAfterDraft: false, waitAtCapture: undefined,
    contactAvailable: false, sender: 'nia@library.example' };
  const mailboxIds = ['screener'];
  const mail = async (method, input, schema) => {
    const own = input.emailId === 'M1' ? messages : [{ ...original(input.emailId, 'T2'), text: 'Synthetic follow-up.' }];
    const source = { accountId: input.accountId, emailId: input.emailId, mailboxIds,
      identity: digest(input.emailId), version: digest(own) };
    let value;
    switch (method) {
      case 'inboxZeroEvidence':
        value = { ...source, messages: own, sender: outcomes.sender, coverage: { total: own.length, incomplete: false } };
        break;
      case 'inboxZeroOriginal':
        value = { original: own[0], sender: outcomes.sender };
        break;
      case 'inboxZeroArchivePreview':
        value = source;
        break;
      case 'inboxZeroRouteState':
        value = { email: outcomes.routeSender ?? outcomes.sender, available: outcomes.contactAvailable,
          contact: outcomes.existingContact ? { name: 'Alex' } : null, proof: digest(outcomes.sender) };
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
      case 'inboxZeroArchive':
        operations.push([method, input]);
        assert.equal(input.version, source.version);
        assert.deepEqual(input.expectedMailboxIds, ['screener']);
        value = outcomes.archive ?? 'confirmed';
        break;
      default: assert.fail(method);
    }
    if (input.emailId === 'M1' && outcomes.evidenceOverride) value = outcomes.evidenceOverride(method, value);
    return schema.parse(value);
  };
  const gtd = async (method, input, schema) => {
    const rows = notes.get(input?.id);
    let result;
    switch (method) {
      case 'browseInventory':
        result = { projects: { source: { id: 'vault', scope: 'Projects', obsidian: { root: 'Life' } }, projects, complete: true },
          areas: { source: { id: 'vault' }, areas: [area] } };
        break;
      case 'listContexts':
        result = { source: 'vault', names: ['Email'] };
        break;
      case 'inboxZeroCreateProject':
        operations.push([method, input]);
        notes.set(input.expectedId, []);
        projects.push({ id: input.expectedId, title: input.name, areaId: input.id });
        result = { state: 'created', id: input.expectedId };
        break;
      case 'readNoteActions':
        if (!rows) throw new Error('Synthetic note is unavailable.');
        result = { version: digest(rows), actions: outcomes.failReadBack ? [] : rows };
        break;
      case 'changeNoteAction': {
        operations.push([method, input]);
        await outcomes.waitAtCapture;
        if (outcomes.failCapture) throw new Error('synthetic private note');
        assert.equal(input.change.version, digest(rows));
        const { change } = input;
        if (change.operation === 'edit') rows.find(row => row.line === change.line).status = change.status;
        else rows.push({ line: rows.length + 1, text: change.text + (change.contexts?.length ? ' [[Contexts/Email]]' : ''), status: 'todo' });
        result = { outcome: 'saved_locally_pending_sync' };
        break;
      }
      default: assert.fail(method);
    }
    return schema.parse(result);
  };
  return { operations, diagnostics, outcomes, messages, notes, original, review: reviewExecution(mail, gtd,
    (...fields) => diagnostics.push(fields)) };
}

async function execute(f, proposal, selected) {
  const [source] = await Promise.all([f.review.readMail(target), f.review.checkTargets(proposal)]);
  const contactProof = selected.includes('contact') ? await f.review.readContactProof(target.accountId, source) : undefined;
  return f.review.execute(target, { proposal, source, selected, contactProof }, new AbortController().signal);
}
const operationNames = f => f.operations.map(([method]) => method);
const alex = { name: 'Alex', address: 'alex@library.example' };

test('the optional contact uses the exact sender and verifies before archive alongside GTD capture', async () => {
  for (const selected of [['contact'], ['contact', 'action'], ['action']]) {
    const f = fixture();
    Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true });
    const result = await execute(f, card({ sender: alex }), selected);
    assert.equal(result.report.status, 'done');
    assert.deepEqual(operationNames(f), [
      ...(selected.includes('action') ? ['changeNoteAction'] : []),
      ...(selected.includes('contact') ? ['inboxZeroRouteWrite'] : []),
      'inboxZeroArchive',
    ]);
    if (selected.includes('contact')) {
      assert.deepEqual(f.operations.at(-2)[1], {
        accountId: target.accountId, emailId: target.anchorId, name: alex.name, expected: digest(alex.address),
      });
      assert.match(result.report.sentence, /added the sender to Fastmail Contacts/i);
    }
  }
});

test('contact uncertainty stops archive and reports verified capture and archive failures separately', async () => {
  for (const contactOutcome of ['uncertain', 'changed', 'lost_reply', 'confirmed']) {
    const f = fixture();
    Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true, contactOutcome, archive: 'changed' });
    const result = await execute(f, card({ sender: alex }), ['contact', 'action']);
    assert.equal(result.report.status, 'needs_you');
    assert.match(result.report.sentence, /action captured/);
    assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroRouteWrite',
      ...(contactOutcome === 'confirmed' ? ['inboxZeroArchive'] : [])]);
    assert.match(result.report.sentence, contactOutcome === 'confirmed' ? /Fastmail contact added.*archive could not be confirmed/ : /Archive was skipped/);
    assert.doesNotMatch(JSON.stringify(f.diagnostics), /synthetic private|alex@/i);
  }
});

test('changed contact evidence stops an approved checklist before any writes', async () => {
  const f = fixture();
  Object.assign(f.outcomes, { sender: alex.address, contactAvailable: true });
  const source = await f.review.readMail(target);
  const contactProof = await f.review.readContactProof(target.accountId, source);
  f.outcomes.existingContact = true;
  assert.deepEqual(await f.review.execute(target, { proposal: card({ sender: alex }), source,
    selected: ['contact', 'action'], contactProof }, new AbortController().signal), { changed: true });
  assert.deepEqual(f.operations, []);
  f.outcomes.routeSender = 'another@library.example';
  await assert.rejects(f.review.readContactProof(target.accountId, source), /Contact sender changed/);
});

test('known project capture verifies text, context and inline due date before archive', async () => {
  const f = fixture();
  const result = await execute(f, card(), ['action']);
  assert.equal(result.report.status, 'done');
  assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroArchive']);
  assert.deepEqual(f.notes.get(project.id), [{ line: 1, status: 'todo',
    text: action.title + ' 📅 2026-12-12 [[Contexts/Email]]' }]);
});

test('Area fallback, optional new project, combined destination and archive only', async () => {
  for (const selected of [[], ['action'], ['project'], ['project', 'action']]) {
    const f = fixture();
    const value = card({ project: undefined, create, action: { ...action, destination: 'area' } });
    assert.equal((await execute(f, value, selected)).report.status, 'done');
    assert.deepEqual(operationNames(f), [
      ...(selected.includes('project') ? ['inboxZeroCreateProject'] : []),
      ...(selected.includes('action') ? ['changeNoteAction'] : []),
      'inboxZeroArchive',
    ]);
    if (selected.includes('action')) assert.equal(f.notes.get(selected.includes('project') ? create.expectedId : area.id).length, 1);
  }
});

test('a verified reply draft moves the verified GTD action to In progress before archive', async () => {
  const f = fixture();
  assert.equal((await execute(f, card({ draft }), ['action', 'draft'])).report.status, 'done');
  assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroReplyDraft', 'changeNoteAction', 'inboxZeroArchive']);
  assert.equal(f.notes.get(project.id)[0].status, 'in_progress');
  assert.equal(f.operations[1][1].body, draft.body);
  assert.equal(f.operations[1][1].emailId, target.anchorId);
});

test('uncertain capture, missing read-back, and draft or archive race use the existing follow-up result', async () => {
  for (const failure of ['failCapture', 'failReadBack', 'failDraft', 'addReplyAfterDraft']) {
    const f = fixture();
    f.outcomes[failure] = true;
    assert.equal((await execute(f, card({ draft }), ['action', 'draft'])).report.status, 'needs_you');
    assert.ok(!operationNames(f).includes('inboxZeroArchive'));
    assert.doesNotMatch(JSON.stringify(f.diagnostics), /private note|secret|Nia|café/i);
  }
});

test('a material new reply after preparation suspends the decision before any write', async () => {
  const f = fixture();
  const value = card();
  const source = await f.review.readMail(target);
  await f.review.checkTargets(value);
  f.messages.push({ ...f.original('Mnew'), text: 'Please use the side door.' });
  assert.deepEqual(await f.review.execute(target, { proposal: value, selected: ['action'], source },
    new AbortController().signal), { changed: true });
  assert.deepEqual(f.operations, []);
});

function deckFixture(f) {
  let saved = { revision: 0, session: null };
  const store = { read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } };
  const threads = new Map();
  const archivedThreads = new Map();
  const prompts = [];
  const archives = [];
  const promotions = [];
  const rows = [
    { conversationId: 'T1', emailId: 'M1', subject: 'Loading entrance' },
    { conversationId: 'T2', emailId: 'M2', subject: 'Next email' },
  ];
  const ports = {
    review: f.review, diagnose: (...fields) => f.diagnostics.push(fields),
    folder: async () => ({ folder: 'Screener', projectId: 'personal' }),
    page: async () => ({ status: 'page', state: 'fixture', total: rows.length, rows }),
    conversation: async (_scope, _before, conversationId) => ({ rows: rows.filter(row => row.conversationId === conversationId) }),
    skim: async () => ({ rows: [] }),
    membership: async (_scope, ids) => rows.filter(row => ids.includes(row.emailId)).map(row => ({ ...row, inFolder: true })),
    find: async (_project, _session, conversation) => threads.has(conversation) ? conversation : undefined,
    parent: async () => 'review-parent',
    parentArchiveTime: async thread => archivedThreads.get(thread) ?? null,
    promote: async (...arguments_) => { promotions.push(arguments_); return true; },
    archive: async (...arguments_) => { archives.push(arguments_); return 'archived'; },
    unarchive: async thread => { archivedThreads.delete(thread); return true; },
    spawn: async (_project, _session, conversation) => { threads.set(conversation, false); return conversation; },
    matches: async (thread, _session, conversation) => thread === conversation && threads.has(thread),
    state: async thread => ({ busy: threads.get(thread), pending: [], owned: [],
      ...(archivedThreads.has(thread) ? { archived: true, failed: true } : {}) }),
    send: async (thread, prompt) => { prompts.push({ thread, prompt }); threads.set(thread, true); },
    cancel: async () => assert.fail('Unexpected cancellation'),
    stop: async thread => { threads.set(thread, false); },
  };
  const deck = decisionDeck(store, ports);
  const view = () => deckRpc.deckRead.output.parse(deck.view()).session;
  async function ready(values = [card(), card()]) {
    await deck.start(scope);
    await deck.wake();
    await deck.wake();
    for (const [index, value] of values.entries()) await deck.publish('T' + (index + 1), value);
    await deck.wake();
  }
  const input = (fields, overrides = {}) => {
    const session = view();
    const row = session.rows.find(row => row.conversationId === session.current);
    return submission.parse({ sessionId: session.id, conversationId: row.conversationId,
      approvalRevision: row.approvalRevision, requestId: randomUUID(),
      ...(fields.kind === 'checklist' ? { selected: ['action'] } : {}), ...fields, ...overrides });
  };
  return { deck, ready, view, input, threads, prompts, store, archives, promotions, archivedThreads, ports };
}

test('existing freeform options remain separate and cannot authorize a structured contact', async () => {
  const f = fixture();
  const { deck, ready, view, input, prompts } = deckFixture(f);
  const option = { label: 'Add contact and archive', instruction: 'Add this exact sender to Contacts and archive this email.' };
  await ready([card({ options: [option] }), card()]);
  const row = view().rows[0];
  assert.equal(row.contactAvailable, undefined);
  assert.equal(row.reviewedEmailCount, 1);
  await assert.rejects(deck.submitCurrent(input({ kind: 'checklist', selected: ['contact'] })), /cannot be applied together/);
  await deck.submitCurrent(input({ kind: 'option', option: 0 }));
  await deck.wake();
  assert.match(prompts.at(-1).prompt, /Add this exact sender to Contacts and archive this email\./);
  assert.deepEqual(f.operations, []);
  await deck.dispose();
});

test('after folder discovery, blocked preparation identifies the failed prerequisite exactly once', async () => {
  for (const [operation, change, stage, reason] of [
    ['inboxZeroArchivePreview', value => ({ ...value, version: 'b'.repeat(64) }), 'archive_preview', 'evidence_version_mismatch'],
    ['inboxZeroArchivePreview', value => ({ ...value, mailboxIds: [] }), 'archive_preview', 'mailbox_membership_missing'],
    ['inboxZeroOriginal', () => { throw new Error('SYNTHETIC_PRIVATE_PROVIDER_PAYLOAD'); }, 'original_metadata', 'unavailable'],
    ['inboxZeroOriginal', () => ({ original: 'SYNTHETIC_PRIVATE_INVALID_PAYLOAD' }), 'original_metadata', 'invalid_response'],
    ['inboxZeroEvidence', value => ({ ...value, messages: [], coverage: { total: 1, incomplete: true } }), 'conversation_evidence', 'no_readable_body'],
  ]) {
    const f = fixture();
    f.outcomes.evidenceOverride = (method, value) => method === operation ? change(value) : value;
    const { deck, view, threads, ports } = deckFixture(f);
    const logs = [];
    ports.diagnose = reviewDiagnostics(message => logs.push(message));
    await deck.start(scope);
    for (let attempt = 0; attempt < 20; attempt++) {
      await deck.wake();
      await setImmediate();
      if (view().rows.some(row => row.conversationId === 'T1' && row.status === 'blocked')) break;
    }
    const session = view();
    assert.equal(session.rows.find(row => row.conversationId === 'T1').status, 'blocked');
    assert.equal(threads.has('T1'), false);
    assert.deepEqual(f.operations, []);
    await deck.wake();
    const relevant = logs.filter(log => log.includes('stage=prepare_' + stage));
    assert.equal(relevant.length, 1);
    assert.match(relevant[0], new RegExp('stage=prepare_' + stage + ' reason=' + reason +
      ' outcome=blocked session=' + session.id + ' message=[a-f0-9]{24}$'));
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PRIVATE_|M1|nia@|Loading entrance/);
    await deck.dispose();
  }
});

test('an unverified proposal destination is logged once for its preparation message', async () => {
  const f = fixture();
  const { deck, view, ports } = deckFixture(f);
  const logs = [];
  ports.diagnose = reviewDiagnostics(message => logs.push(message));
  await deck.start(scope);
  await deck.wake();
  await deck.wake();
  const proposal = card({ project: reference('project', 'SYNTHETIC_PRIVATE_DESTINATION') });
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(deck.publish('T1', proposal), /review operation could not be confirmed/);
  await deck.wake();
  assert.equal(view().rows.find(row => row.conversationId === 'T1').status, 'blocked');
  assert.equal(logs.filter(log => log.includes('stage=prepare_gtd_target reason=target_mismatch outcome=blocked')).length, 1);
  assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PRIVATE_DESTINATION|M1/);
  assert.deepEqual(f.operations, []);
  await deck.dispose();
});

test('archive stops only the bound parent and allows an authorized checklist to drain', async () => {
  const f = fixture();
  const { deck, ready, input, view, store, archivedThreads } = deckFixture(f);
  await ready();
  const before = view();
  deck.parentArchived('old-parent', 1);
  deck.parentArchived('T1', 2);
  assert.equal(view().phase, 'active');
  const capture = Promise.withResolvers();
  f.outcomes.waitAtCapture = capture.promise;
  const approved = input({ kind: 'checklist' });
  await deck.submitCurrent(approved);
  await deck.wake();
  await setImmediate();
  assert.deepEqual(operationNames(f), ['changeNoteAction']);
  const pending = input({ kind: 'checklist' });
  deck.submit(pending);
  archivedThreads.set(before.parentThreadId, 3);
  archivedThreads.set('T2', 3);
  deck.parentArchived(before.parentThreadId, 3);
  assert.equal(view().phase, 'stopped');
  assert.equal(view().stoppedByArchive, true);
  assert.equal(view().lane.conversationId, 'T1');
  assert.equal(store.read().session.queue.length, 0);
  assert.throws(() => deck.submit({ ...pending, requestId: randomUUID() }), /Resume the session/);
  await assert.rejects(deck.resume({ sessionId: before.id }), /settle before resuming/);
  capture.resolve();
  await setImmediate();
  await deck.wake();
  assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroArchive']);
  assert.equal(f.operations.at(-1)[1].emailId, 'M1');
  assert.equal(view().results[0].requestId, approved.requestId);
  assert.equal(view().results[0].status, 'done');
  const stopped = store.read();
  deck.parentArchived(before.parentThreadId, 3);
  assert.deepEqual(store.read(), stopped);
  await deck.resume({ sessionId: before.id });
  deck.parentArchived(before.parentThreadId, 3);
  assert.equal(view().phase, 'active');
  assert.equal(view().current, 'T2');
  assert.equal(archivedThreads.size, 0);
  assert.equal(view().rows[1].approvalRevision, pending.approvalRevision);
  await deck.dispose();
});

test('a new archive during Resume keeps the same review stopped', async () => {
  const f = fixture();
  const { deck, ready, view, ports, archivedThreads } = deckFixture(f);
  await ready();
  const { id, parentThreadId } = view();
  archivedThreads.set(parentThreadId, 1);
  await deck.wake(); // Recover a host archive that supplied no event.
  assert.equal(view().phase, 'stopped');
  const unarchive = ports.unarchive;
  ports.unarchive = async thread => {
    await unarchive(thread);
    archivedThreads.set(thread, 2);
    deck.parentArchived(thread, 2);
    return true;
  };
  await assert.rejects(deck.resume({ sessionId: id }), /archived again|stopped while reopening/);
  assert.equal(view().phase, 'stopped');
  ports.unarchive = unarchive;
  await deck.resume({ sessionId: id });
  assert.equal(view().current, 'T1');
  assert.deepEqual(f.operations, []);
  await deck.dispose();
});

test('unavailable parent state defers dispatch and logs a bounded diagnostic', async () => {
  const f = fixture();
  const { deck, ready, input, view, ports, archivedThreads } = deckFixture(f);
  await ready();
  const parentArchiveTime = ports.parentArchiveTime;
  ports.parentArchiveTime = async () => { throw new Error('synthetic private thread content'); };
  deck.submit(input({ kind: 'checklist' }));
  await deck.wake();
  await deck.wake();
  assert.deepEqual(f.operations, []);
  assert.deepEqual(f.diagnostics, [['review_parent_archive_state', 'unavailable']]);
  archivedThreads.set(view().parentThreadId, 1);
  ports.parentArchiveTime = parentArchiveTime;
  await deck.wake();
  assert.equal(view().phase, 'stopped');
  assert.equal(view().current, null);
  assert.deepEqual(f.operations, []);
  await deck.dispose();
});

test('native proposal edits keep the card current and invalidate its old approval', async () => {
  const f = fixture();
  const { deck, ready, input, view, threads, prompts, archives } = deckFixture(f);
  await ready();
  const old = input({ kind: 'checklist' });
  const revised = card({ action: { ...action, title: 'Confirm the approved loading entrance' }, draft });
  const edit = { approvalRevision: old.approvalRevision, proposal: revised };
  await assert.rejects(deck.revise('T2', edit), /does not match/);
  await deck.revise('T1', edit);
  await assert.rejects(deck.revise('T1', edit), /does not match/);
  assert.equal(view().current, 'T1');
  assert.equal(view().reviewed, 0);
  assert.notEqual(view().rows[0].approvalRevision, old.approvalRevision);
  assert.throws(() => deck.submit(old), /This card changed/);
  assert.deepEqual(f.operations, []);

  const approved = input({ kind: 'checklist' });
  threads.set('T1', true);
  deck.submit(approved);
  deck.submit(approved);
  await deck.wake();
  assert.equal(view().current, 'T2');
  assert.equal(view().reviewed, 1);
  assert.deepEqual(f.operations, []);
  assert.deepEqual(prompts, []);
  threads.set('T1', false);
  await deck.wake();
  await setImmediate();
  await deck.wake();
  await deck.dispose();
  assert.equal(operationNames(f).filter(name => name === 'changeNoteAction').length, 1);
  assert.deepEqual(archives, [['T1', view().id, 'T1']]);
});

test('persisted hidden review and pending chat recover on the original conversation without replay', async () => {
  const f = fixture();
  const { deck, ready, input, view, store, promotions, prompts } = deckFixture(f);
  await ready();
  const old = store.read();
  const requestId = randomUUID();
  const item = old.session.items[0];
  delete item.visible;
  item.chat = { input: { requestId, text: 'Which entrance?' }, dispatched: true, pending: true };
  store.save(old);
  await deck.wake();
  assert.deepEqual(promotions, [['T1', old.session.id, 'T1', 'review-parent', requestId]]);
  assert.deepEqual(prompts, []);
  assert.deepEqual(view().rows[0].previousChat, { text: 'Which entrance?', reply: undefined, interrupted: true });
  assert.equal(view().rows[0].approvalRevision, item.approvalRevision);
  assert.equal(view().current, 'T1');
  deck.submit(input({ kind: 'checklist' }));
  assert.equal(view().current, 'T2');
  await deck.dispose();
});

test('a decision with uncertain effects leaves its exact conversation available', async () => {
  const f = fixture();
  f.outcomes.archive = 'uncertain';
  const { deck, ready, input, view, archives } = deckFixture(f);
  await ready();
  await deck.submitCurrent(input({ kind: 'checklist' }));
  await deck.wake();
  await setImmediate();
  await deck.wake();
  assert.equal(view().results[0].status, 'needs_you');
  assert.equal(view().rows[0].threadId, 'T1');
  assert.deepEqual(archives, []);
  await deck.dispose();
});

test('mail changes restore the same email for preparation without replaying the accepted plan', async () => {
  const f = fixture();
  const { deck, ready, input, view, threads } = deckFixture(f);
  await ready();
  const decision = input({ kind: 'checklist' });
  f.messages.push({ ...f.original('Mnew'), text: 'The time moved to 10:30.' });
  deck.submit(decision);
  for (let i = 0; i < 10 && !threads.get('T1'); i++) {
    await deck.wake();
    await setImmediate();
  }
  assert.ok(threads.get('T1'), 'the original email thread prepared again');
  assert.equal(view().rows[0].mail.total, 2);
  assert.equal(view().reviewed, 0);
  assert.equal(f.operations.length, 0);
  await deck.publish('T1', card({ context: 'The new Fastmail reply moves the time to 10:30.' }));
  threads.set('T1', false);
  await deck.wake();
  deck.submit(decision);
  assert.equal(view().reviewed, 0);
  assert.notEqual(view().rows[0].approvalRevision, decision.approvalRevision);
  await deck.dispose();
});
