import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck } from '../deck.ts';
import { deckRpc, proposal } from '../deck-contract.ts';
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
          contact: outcomes.existingContact ? { name: 'Alex' } : null, proof: digest([outcomes.sender, Boolean(outcomes.existingContact)]) };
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
      ...(types.includes('action') ? ['changeNoteAction'] : []),
      ...(types.includes('contact') ? ['inboxZeroRouteWrite'] : []),
      'inboxZeroArchive',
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
    assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroRouteWrite',
      ...(contactOutcome === 'confirmed' ? ['inboxZeroArchive'] : [])]);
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
  assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroArchive']);
  assert.deepEqual(f.notes.get(project.id), [{ line: 1, status: 'todo', text: action.title + ' 📅 2026-12-12 [[Contexts/Email]]' }]);
});

test('Area fallback, optional new project, combined destination and archive only', async () => {
  for (const types of [[], ['action'], ['project'], ['project', 'action']]) {
    const f = fixture();
    const value = card([create, { ...action, target: area }], { project: undefined });
    assert.equal((await execute(f, value, types)).result.status, 'done');
    assert.deepEqual(operationNames(f), [
      ...(types.includes('project') ? ['inboxZeroCreateProject'] : []),
      ...(types.includes('action') ? ['changeNoteAction'] : []),
      'inboxZeroArchive',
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

test('a verified reply draft moves the verified GTD action to In progress before archive', async () => {
  const f = fixture();
  assert.equal((await execute(f, card([action, draft]), ['action', 'draft'])).result.status, 'done');
  assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroReplyDraft', 'changeNoteAction', 'inboxZeroArchive']);
  assert.equal(f.notes.get(project.id)[0].status, 'in_progress');
  assert.equal(f.operations[1][1].body, draft.body);
  assert.equal(f.operations[1][1].emailId, target.anchorId);
});

test('uncertain capture, missing read-back, and draft or archive race leave the email for the owner', async () => {
  for (const failure of ['failCapture', 'failReadBack', 'failDraft', 'addReplyAfterDraft']) {
    const f = fixture();
    f.outcomes[failure] = true;
    const { result } = await execute(f, card([action, draft]), ['action', 'draft']);
    assert.equal(result.status, 'needs_you');
    assert.ok(result.items.some(item => item.status === 'needs_you'));
    assert.ok(!operationNames(f).includes('inboxZeroArchive'));
    assert.doesNotMatch(JSON.stringify(f.diagnostics), /private note|secret|Nia|café/i);
  }
});

test('HTML-only or unreadable bodies still produce a card with the reason', async () => {
  const f = fixture();
  f.outcomes.evidenceOverride = (method, value) => method === 'inboxZeroEvidence'
    ? { ...value, messages: [], coverage: { total: 1, incomplete: true }, bodyUnavailable: 'no_visible_html' } : value;
  const snapshot = await f.review.readMail(target);
  assert.equal(snapshot.mail.bodyUnavailable, 'no_visible_html');
  assert.equal(snapshot.mail.message.excerpt, '');
  f.outcomes.evidenceOverride = (method, value) => method === 'inboxZeroEvidence'
    ? { ...value, messages: [], coverage: { total: 1, incomplete: true } } : value;
  assert.equal((await f.review.readMail(target)).mail.bodyUnavailable, 'no_readable_body');
});

test('preparation identifies a failed source check exactly once and never spawns a thread', async () => {
  for (const [operation, change, stage, reason] of [
    ['inboxZeroArchivePreview', value => ({ ...value, version: 'b'.repeat(64) }), 'archive_preview', 'evidence_version_mismatch'],
    ['inboxZeroOriginal', () => { throw new Error('SYNTHETIC_PRIVATE_PROVIDER_PAYLOAD'); }, 'original_metadata', 'unavailable'],
    ['inboxZeroOriginal', () => ({ original: 'SYNTHETIC_PRIVATE_INVALID_PAYLOAD' }), 'original_metadata', 'invalid_response'],
  ]) {
    const f = fixture();
    f.outcomes.evidenceOverride = (method, value) => method === operation ? change(value) : value;
    const logs = [];
    let saved = { revision: 0, session: null };
    const spawned = [];
    const rows = [{ conversationId: 'T1', emailId: 'M1', subject: 'Loading entrance' }];
    const deck = decisionDeck({ read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } }, {
      review: f.review, diagnose: reviewDiagnostics(message => logs.push(message)),
      folder: async () => ({ folder: 'Screener', projectId: 'personal' }),
      page: async () => ({ status: 'page', state: 'fixture', total: 1, rows }),
      conversation: async () => ({ rows }), skim: async () => ({ rows: [] }),
      membership: async () => rows.map(row => ({ ...row, inFolder: true })),
      find: async () => undefined, parent: async () => 'parent', reopen: async () => true,
      spawn: async (...args) => { spawned.push(args); return 'thread'; },
      matches: async () => true, state: async () => ({ busy: false, pending: [] }), send: async () => {},
      archive: async () => 'archived',
    });
    await deck.start(scope);
    for (let attempt = 0; attempt < 20 && !deck.view().session.conversations.some(row => row.status === 'blocked'); attempt++) {
      await deck.wake();
      await setImmediate();
    }
    const view = deckRpc.deckRead.output.parse(deck.view()).session;
    assert.equal(view.conversations[0].status, 'blocked');
    assert.deepEqual(spawned, []);
    await deck.wake();
    const relevant = logs.filter(log => log.includes('stage=prepare_' + stage));
    assert.equal(relevant.length, 1, logs.join('\n'));
    assert.match(relevant[0], new RegExp('stage=prepare_' + stage + ' reason=' + reason + ' outcome=blocked session=' + view.id + ' message=[a-f0-9]{24}$'));
    assert.doesNotMatch(logs.join('\n'), /SYNTHETIC_PRIVATE|M1\b/);
    await deck.dispose();
  }
});
