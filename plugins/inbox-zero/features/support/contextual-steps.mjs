import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Given, When, Then, After } from '@cucumber/cucumber';
import { DatabaseSync } from 'node:sqlite';
import { reviewService } from '../../review.ts';
import { sqliteReviewStore } from '../../review-state.ts';
import { reviewState } from '../../review-contract.ts';

const accountId = 'u10203040';
const folder = 'Inbox';
const scope = { accountId, mailboxId: folder, order: 'oldest' };
const hash = 'a'.repeat(64);
const project = { source: 'school', kind: 'project', id: 'Projects/Consent.md' };
const area = { source: 'school', kind: 'area', id: 'Areas/School.md' };
const someday = { source: 'school', kind: 'project', id: 'Projects/Someday/School ideas.md' };
const agenda = { source: 'school', kind: 'project', id: 'Projects/Anna Agenda.md' };
const original = (id, subject, folders = ['Inbox']) => ({ id, subject, folders, receivedAt: '2026-12-03T01:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/T' + id + '.' + id + '?u=10203040' });

function scenario(world, originals, plans) {
  const db = new DatabaseSync(':memory:');
  const store = sqliteReviewStore({ database: () => db, migrate: (_, sql) => sql.forEach(statement => db.exec(statement)) });
  const reads = [], bodyInputs = [], captures = new Map(), archived = [], note = [];
  const scan = new Map(originals.map(item => [item.id, item]));
  const expected = id => {
    const { folders: mailboxIds, ...mail } = scan.get(id);
    const version = createHash('sha256').update(id).digest('hex');
    return { accountId, emailId: id, mailboxIds: [...mailboxIds], identity: version, version, original: mail };
  };
  const ports = {
    async queue({ mailboxId }, offset) { return [...scan.values()].filter(mail => mail.folders.includes(mailboxId)).slice(offset, offset + 5).map(mail => mail.id); },
    async validateFolder(_, mailboxId) { return ['Inbox', 'Paperwork'].includes(mailboxId); },
    async mailFolders() { return { accountId, folders: [{ id: 'Inbox', path: 'Inbox', inbox: true }, { id: 'Paperwork', path: 'Paperwork', inbox: false }] }; },
    async readOriginal(_, id) { return expected(id); },
    async readSource(_, id) { const { original: _original, ...read } = expected(id); return read; },
    async evidence(_, id) {
      const { original, ...read } = expected(id);
      return { ...read, messages: [{ ...original, text: 'Generated details for ' + original.subject }] };
    },
    async investigate(evidence) {
      const ids = evidence.messages.map(item => item.id);
      bodyInputs.push(ids);
      if (ids.length > 1) return plans.combined;
      return plans[ids[0]] ?? [];
    },
    async related(_, anchor, query) {
      reads.push({ anchor, query });
      return { matches: (plans.related?.[anchor]?.[query] ?? []).map(id => {
        const { original, mailboxIds } = expected(id); return { original, mailboxIds };
      }), incomplete: false };
    },
    async suggestTarget(finding) {
      return ({ existing_project: { ...project, title: 'Consent', basis: 'correspondence' },
        agenda: { ...agenda, title: 'Anna Agenda', basis: 'agenda' },
        someday: { ...someday, title: 'School ideas', basis: 'someday' } })[finding.hints.kind];
    },
    suggestCalendar: async () => plans.calendar,
    async projectDestination(_, title) { return { source: area.source, kind: 'project', id: 'Projects/' + title + '.md' }; },
    async capture(effect, id, reconcile) {
      if (reconcile) return captures.has(id) ? 'confirmed' : 'uncertain';
      assert.equal(captures.has(id), false);
      captures.set(id, effect);
      const text = [effect.action, ...effect.links.map((url, index) => '[Email ' + (index + 1) + '](' + url + ')')].join(' ');
      if (effect.correction && note.length) {
        const row = note[effect.correction.line - 1];
        assert.equal(row.text, effect.correction.previous);
        Object.assign(row, { text });
      } else note.push({ text });
      if (effect.project && plans.loseProjectResponse) throw Error('Synthetic lost project save result');
      return 'confirmed';
    },
    async captureEvidence(effect, id) {
      const expected = [effect.action, ...effect.links.map((url, index) => '[Email ' + (index + 1) + '](' + url + ')')].join(' ');
      const matches = note.map((row, index) => ({ ...row, line: index + 1 })).filter(row => row.text === expected);
      return { receipt: captures.has(id) ? 'saved_locally_pending_sync' : null, noteVersion: hash, actionPresent: matches.length > 0,
        ...(matches.length === 1 ? { currentAction: matches[0] } : {}) };
    },
    async archive(plan, _id, reconcile) {
      assert.equal(reconcile, false);
      const mail = scan.get(plan.emailId);
      assert.deepEqual(mail.folders, plan.mailboxIds);
      mail.folders = mail.folders.filter(box => !plan.expectedMailboxIds.includes(box));
      if (plan.filing === 'paperwork') mail.folders.push(plan.destMailboxId);
      else archived.push(mail.id);
      return 'confirmed';
    },
    diagnose() {},
  };
  world.ctx = { db, store, reads, bodyInputs, captures, archived, scan, ports, note };
  world.open = () => {
    world.review = reviewService(store, ports);
    return world.review;
  };
  world.view = () => reviewState.parse(world.review.view());
  world.open();
}
const decision = (summary, sourceIds, hints, action) => ({ summary, sourceIds, hints, ...(action ? { action } : {}) });
const get = (world, kind) => world.view().decisions.find(item => item.hints?.kind === kind);
const ref = ({ id, revision }) => ({ id, revision });
async function readFolder(world, mailboxId, emailId, item) {
  if (emailId) await world.review.startSource({ ...ref(item), emailId, mailboxId });
  else await world.review.start({ ...scope, mailboxId });
  await world.review.untilIdle();
}

Given('a bulletin with a consent form and a separate agenda item', function () {
  const bulletin = original('Mbulletin', 'Trips and concerts');
  const correction = original('Mteacher', 'Thursday is the deadline', ['Paperwork']);
  const calendar = decision('Raise the concert with Anna', [bulletin.id], { kind: 'agenda', projectTitle: 'Anna Agenda' }, 'Ask Anna about the concert');
  const initial = decision('Consent form is due Friday', [bulletin.id], { kind: 'existing_project', relatedQuery: 'Consent deadline', existingAction: 'Return the consent form by Friday' }, 'Return the consent form by Friday');
  const revised = decision('Teacher moved the deadline to Thursday', [bulletin.id, correction.id], initial.hints, 'Return the consent form by Thursday');
  scenario(this, [bulletin, correction], { [bulletin.id]: [initial, calendar], combined: [revised], related: { [bulletin.id]: { 'Consent deadline': [correction.id] } } });
});
When('I open the review round', async function () { await readFolder(this, 'Inbox'); });
Then('the teacher correction is already offered and its body has not been sent to the model', async function () {
  const item = get(this, 'existing_project');
  assert.deepEqual(item.related.matches.map(row => row.original.id), ['Mteacher']);
  assert.deepEqual(this.ctx.bodyInputs, [['Mbulletin']]);
  assert.ok(this.ctx.reads.some(read => read.query === item.related.query));
  await assert.rejects(this.review.approve({ ...ref(item), target: project, action: item.action }), /related originals/);
});
When('I review the selected correction with its separate consent and confirm the existing action edit', async function () {
  const item = get(this, 'existing_project');
  const selection = { ...ref(item), query: item.related.query, emailIds: ['Mteacher'] };
  const { proof } = await this.review.previewRelated(selection);
  assert.deepEqual(this.ctx.bodyInputs, [['Mbulletin']]);
  const { findings: [result] } = await this.review.scoutRelated({ ...selection, proof });
  assert.deepEqual(this.ctx.bodyInputs.at(-1), ['Mbulletin', 'Mteacher']);
  const { sourceIds: _, ...wording } = result;
  await this.review.attachRelated({ ...selection, proof, wording });
  const revised = get(this, 'existing_project');
  await readFolder(this, 'Paperwork', 'Mteacher', revised);
  const linked = get(this, 'existing_project');
  assert.equal(linked.suggestedTarget.basis, 'correspondence');
  await this.review.approve({ ...ref(linked), target: project, action: linked.action,
    correction: { line: 3, version: hash, previous: 'Return the consent form by Friday' } });
});
Then('the Thursday action is corrected and the bulletin remains for the agenda decision', function () {
  assert.deepEqual(this.ctx.archived, ['Mteacher']);
  const [effect] = this.ctx.captures.values();
  assert.equal(effect.correction.previous, 'Return the consent form by Friday');
  assert.equal(effect.action, 'Return the consent form by Thursday');
  assert.equal(effect.links.length, 2);
  assert.ok(this.ctx.scan.get('Mbulletin').folders.includes('Inbox'));
});
When('I capture the concert for the offered agenda', async function () {
  await readFolder(this, 'Inbox');
  const item = get(this, 'agenda');
  assert.equal(item.suggestedTarget.id, agenda.id);
  await this.review.approve({ ...ref(item), target: agenda, action: item.action });
});
Then('the bulletin can archive', function () { assert.deepEqual(this.ctx.archived, ['Mteacher', 'Mbulletin']); });

Given('mail about a new outcome and another idea for Someday', function () {
  const club = original('Mclub', 'Start a school club'), idea = original('Midea', 'Maybe host a reading day');
  scenario(this, [club, idea], { loseProjectResponse: true, [club.id]: [decision('Start a reading club', [club.id], {
    kind: 'new_project', projectOutcome: 'Open the reading club', areaTitle: 'School',
  }, 'Ask the librarian for a room')], [idea.id]: [decision('Maybe have a reading day', [idea.id], {
    kind: 'someday', projectTitle: 'School ideas',
  }, 'Explore a school reading day')] });
});
Then('the new-project question offers an outcome and a separate Someday destination', function () {
  assert.equal(get(this, 'new_project').hints.projectOutcome, 'Open the reading club');
  assert.equal(get(this, 'someday').suggestedTarget.id, someday.id);
});
When('I approve the project outcome and initial action and reopen the round', async function () {
  const item = get(this, 'new_project');
  await this.review.approve({ ...ref(item), target: area, project: item.hints.projectOutcome, action: item.action });
  assert.equal(get(this, 'new_project').outcome, 'uncertain');
  await this.review.close();
  this.open();
  await this.review.recover();
  await readFolder(this, 'Inbox');
});
Then('exactly one confirmed project contains the source link and the Someday item remains open', function () {
  assert.equal(this.ctx.captures.size, 1);
  const [record] = this.ctx.captures.values();
  assert.equal(record.project.areaId, area.id);
  assert.equal(record.target.id, 'Projects/Open the reading club.md');
  assert.equal(record.links[0], this.ctx.scan.get('Mclub').url);
  assert.deepEqual(this.ctx.archived, ['Mclub']);
  assert.equal(get(this, 'someday').state, 'open');
});
When('I capture the separate idea for Someday', async function () {
  const item = get(this, 'someday');
  await this.review.approve({ ...ref(item), target: someday, action: item.action });
});
Then('the idea is linked in its Someday destination', function () {
  assert.equal([...this.ctx.captures.values()].at(-1).target.id, someday.id);
  assert.deepEqual(this.ctx.archived, ['Mclub', 'Midea']);
});

Given('three reports of one fundraiser and a commitment on the anchor email', function () {
  const a = original('MnewsA', 'Fundraiser results and a request');
  const b = original('MnewsB', 'Fundraiser total', ['Paperwork']);
  const c = original('MnewsC', 'Fundraiser receipts published', ['Paperwork']);
  const news = decision('The fundraiser reached its target', [a.id], { kind: 'news', relatedQuery: 'Fundraiser' });
  const combined = { ...news, sourceIds: [a.id, b.id, c.id] };
  scenario(this, [a,b,c], { [a.id]: [news, decision('Choose who will collect the posters', [a.id], { kind: 'one_off' }, 'Assign a poster pickup')],
    related: { [a.id]: { Fundraiser: [b.id, c.id] } }, combined: [combined] });
});
Then('both related reports are visible before I enter any search terms', function () {
  assert.equal(get(this, 'news').related.matches.length, 2);
});
When('I verify and acknowledge the grouped fundraiser news', async function () {
  const item = get(this, 'news');
  const input = { ...ref(item), query: item.related.query, emailIds: ['MnewsB', 'MnewsC'] };
  const { proof } = await this.review.previewRelated(input);
  const { findings: [{ sourceIds: _, ...wording }] } = await this.review.scoutRelated({ ...input, proof });
  await this.review.attachRelated({ ...input, proof, wording });
  for (const id of input.emailIds) await readFolder(this, 'Paperwork', id, get(this, 'news'));
  const grouped = get(this, 'news');
  assert.equal(grouped.originals.length, 3);
  await this.review.dismiss(ref(grouped));
  assert.equal(get(this, 'news').acknowledged, true);
});
Then('the two independent reports can archive and the anchor still needs its other decision', async function () {
  assert.deepEqual(this.ctx.archived, ['MnewsB', 'MnewsC']);
  await readFolder(this, 'Inbox');
  assert.equal(get(this, 'one_off').state, 'open');
});

Given('an Inbox email with an existing unrelated label and one open decision', function () {
  const invoice = original('Minvoice', 'Paperwork invoice', ['Inbox', 'School label']);
  scenario(this, [invoice], { [invoice.id]: [decision('Pay the invoice', [invoice.id], { kind: 'one_off' }, 'Pay the invoice')] });
});
When('I approve filing that original in Paperwork', async function () {
  const { proof } = await this.review.paperworkPreview('Minvoice');
  await this.review.paperwork('Minvoice', proof);
});
Then('the filing preserves the unrelated label and prepares the same decision in Paperwork', async function () {
  assert.deepEqual(this.ctx.scan.get('Minvoice').folders, ['School label', 'Paperwork']);
  assert.deepEqual(this.ctx.archived, []);
  const previous = get(this, 'one_off');
  await readFolder(this, 'Paperwork');
  assert.equal(get(this, 'one_off').id, previous.id);
  assert.equal(get(this, 'one_off').state, 'open');
});

Given('a time correction that names an existing event and reference', function () {
  const invitation = original('Minvite', 'Winter concert moved to 7 p.m.');
  scenario(this, [invitation], {
    [invitation.id]: [decision('The winter concert starts an hour later', [invitation.id], {
      kind: 'calendar_reference', calendar: { title: 'Winter concert', proposedStart: '2026-12-10T19:00', originalDate: '2026-12-10' },
      reference: { title: 'School', heading: 'Concert', text: 'The concert starts at 7 p.m.' },
    })],
    calendar: { emailId: invitation.id, from: '2026-12-03', to: '2026-12-17', incomplete: false,
      events: [{ title: 'Winter concert', eventId: 'one', calendarId: 'family', calendarName: 'Family', start: '2026-12-10T18:00:00',
        timeZone: 'America/Vancouver', duration: 'PT1H', attendeeCount: 2 }],
      note: { vaultId: 'school', path: 'Reference/School.md', heading: 'Concert', text: 'The concert starts at 7 p.m.' } },
  });
});
Then('the chosen event and note and the proposed Vancouver time are already available', function () {
  const item = get(this, 'calendar_reference');
  assert.equal(item.hints.calendar.proposedStart, '2026-12-10T19:00');
  assert.equal(item.suggestedCalendar.events[0].start, '2026-12-10T18:00:00');
  assert.equal(item.suggestedCalendar.note.path, 'Reference/School.md');
  assert.equal(item.suggestedCalendar.events[0].attendeeCount, 2);
});
After(async function () { await this.review?.close(); this.ctx?.db.close(); });

Given('a trip bulletin and two possible separate corrections', function () {
  const bulletin = original('Mtrip', 'Trip bulletin');
  const two = [original('Mcity', 'Correction for the city trip', ['Paperwork']), original('Mpark', 'Correction for the park trip', ['Paperwork'])];
  scenario(this, [bulletin, ...two], {
    Mtrip: [decision('Confirm the trip deadline', [bulletin.id], { kind: 'one_off', relatedQuery: 'Trip deadline' }, 'Confirm the deadline')],
    related: { Mtrip: { 'Trip deadline': two.map(mail => mail.id) } },
  });
});
Then('both trip candidates are visible and capture stays blocked', async function () {
  const item = get(this, 'one_off');
  assert.deepEqual(item.related.matches.map(row => row.original.id), ['Mcity', 'Mpark']);
  assert.deepEqual(this.ctx.bodyInputs, [['Mtrip']]);
  await assert.rejects(this.review.approve({ ...ref(item), target: area, action: item.action }), /related originals/);
});
When('I link only the correction for the correct trip', async function () {
  const item = get(this, 'one_off');
  const input = { ...ref(item), query: item.related.query, emailIds: ['Mpark'] };
  const preview = await this.review.previewRelated(input);
  await this.review.attachRelated({ ...input, proof: preview.proof });
});
Then('the unchosen correction stays outside the decision', function () {
  const item = get(this, 'one_off');
  assert.deepEqual(item.sourceIds, ['Mtrip','Mpark']);
  assert.equal(item.related, undefined);
  assert.deepEqual(this.ctx.archived, []);
  assert.deepEqual(this.ctx.bodyInputs, [['Mtrip']]);
});

Given('a quick task and a question to revisit in one email', function () {
  const mail = original('Mquick', 'Receipt and a larger request');
  scenario(this, [mail], { Mquick: [
    decision('Confirm that the receipt arrived', [mail.id], { kind: 'quick_done' }),
    decision('Decide whether to host the term event', [mail.id], { kind: 'defer' }, 'Decide whether the school should host the term event'),
  ] });
});
When('I confirm that the quick task was already handled', async function () {
  await this.review.dismiss(ref(get(this, 'quick_done')));
});
Then('the email stays open for the deferred question and no redundant task exists', function () {
  assert.equal(this.ctx.captures.size, 0);
  assert.equal(get(this, 'defer').state, 'open');
  assert.deepEqual(this.ctx.archived, []);
});
When('I capture what needs further thought in the selected Area', async function () {
  const item = get(this, 'defer');
  await this.review.approve({ ...ref(item), target: area, action: item.action });
});
Then('the linked question is captured and the email can archive', function () {
  const [effect] = this.ctx.captures.values();
  assert.match(effect.action, /^Decide whether/);
  assert.equal(effect.links[0], this.ctx.scan.get('Mquick').url);
  assert.deepEqual(this.ctx.archived, ['Mquick']);
});

Given('a captured Friday action whose original still has a separate decision', async function () {
  const mail = original('Mfirst', 'Trip consent and concert');
  const first = decision('The consent form is due Friday', [mail.id], { kind: 'existing_project', relatedQuery: 'Consent date' }, 'Return the consent form by Friday');
  this.reopenedPlans = {
    Mfirst: [first, decision('Discuss the concert with Anna', [mail.id], { kind: 'agenda' }, 'Raise the concert on the agenda')],
    combined: [{ ...first, summary: 'The form is due Thursday', action: 'Return the consent form by Thursday', sourceIds: [mail.id, 'Mlate'] }],
    related: {},
  };
  scenario(this, [mail], this.reopenedPlans);
  await readFolder(this, 'Inbox');
  const item = get(this, 'existing_project');
  this.earlierDecision = item.id;
  await this.review.approve({ ...ref(item), target: project, action: item.action });
  assert.equal(this.ctx.note.length, 1);
  assert.equal(get(this, 'existing_project').outcome, 'confirmed');
  assert.deepEqual(this.ctx.archived, []);
});
When('a separate Thursday correction appears and I link that original', async function () {
  this.ctx.scan.set('Mlate', original('Mlate', 'Correction to Thursday', ['Paperwork']));
  this.reopenedPlans.related.Mfirst = { 'Consent date': ['Mlate'] };
  await readFolder(this, 'Inbox');
  const item = get(this, 'existing_project');
  assert.equal(item.id, this.earlierDecision);
  const input = { ...ref(item), query: item.related.query, emailIds: ['Mlate'] };
  const { proof } = await this.review.previewRelated(input);
  const { findings: [{ sourceIds: _, ...wording }] } = await this.review.scoutRelated({ ...input, proof });
  await this.review.attachRelated({ ...input, proof, wording });
});
Then('Inbox Zero offers the exact previous action and blocks a default second capture', async function () {
  const item = get(this, 'existing_project');
  assert.deepEqual(item.previousCapture, project);
  this.verifiedPrevious = await this.review.priorAction(ref(item));
  assert.equal(this.verifiedPrevious.state, 'verified');
  assert.match(this.verifiedPrevious.correction.previous, /Return the consent form by Friday/);
  await assert.rejects(this.review.approve({ ...ref(item), target: project, action: item.action }), /previous action correction/);
  assert.equal(this.ctx.note.length, 1);
});
When('I approve the correction to that previous action', async function () {
  const item = get(this, 'existing_project');
  await this.review.approve({ ...ref(item), target: this.verifiedPrevious.target, correction: this.verifiedPrevious.correction, action: item.action });
});
Then('GTD has one corrected action linking both originals and the other decision stays open', function () {
  assert.equal(this.ctx.note.length, 1);
  assert.match(this.ctx.note[0].text, /Return the consent form by Thursday/);
  assert.ok(this.ctx.note[0].text.includes(this.ctx.scan.get('Mfirst').url));
  assert.ok(this.ctx.note[0].text.includes(this.ctx.scan.get('Mlate').url));
  assert.equal(get(this, 'existing_project').outcome, 'confirmed');
  assert.equal(get(this, 'agenda').state, 'open');
  assert.deepEqual(this.ctx.archived, []);
});
When('the previous GTD action cannot be matched', function () {
  this.ctx.note[0].text = 'Edited in GTD while the original was being reviewed';
});
Then('the earlier action is ambiguous and a new action requires a deliberate choice', async function () {
  const item = get(this, 'existing_project');
  assert.deepEqual(await this.review.priorAction(ref(item)), { state: 'ambiguous', target: project });
  await assert.rejects(this.review.approve({ ...ref(item), target: project, action: item.action }), /explicitly choose/);
  assert.equal(this.ctx.note.length, 1);
  await this.review.approve({ ...ref(item), target: project, action: item.action, additionalAction: true });
  assert.equal(this.ctx.note.length, 2);
});
