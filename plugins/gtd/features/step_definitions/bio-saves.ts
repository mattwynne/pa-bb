// A bio that was not saved keeps the text he edited (Plan 072): the panel's bio save and the bio tool, over the stand-in
// Obsidian. What he is told is the page's words for GTD's answer; the form itself is checked by the UI tests.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { After, Given, Then, When } from '@cucumber/cucumber';
import { Installation } from '../support/installation.ts';
import { answer as standIn, sha } from '../support/obsidian-stand-in.ts';
import { bioRetryable } from '../../domain/people.ts';
import { bioSaveWords } from '../../person-bio-form.tsx';
import type { GtdWorld } from '../support/world.ts';

type Saved = { operationId: string; outcome: 'saved_locally_pending_sync' | 'not_saved' | 'uncertain'; reason?: 'changed' | 'expired' | 'invalid_section' | 'busy' | 'unavailable' };
type Bio = {
  installation: Installation;
  /** Replaces Obsidian's answer to the next bio save, once. */
  nextSave?: (input: any) => unknown;
  /** Each bio save Obsidian was asked for: its version and text. */
  sent: { expectedHash: string; bio: string }[];
  draftId?: string; drafted?: string; text?: string; answer?: Saved;
  tool?: Promise<any>; toolAnswer?: any; form?: string;
};
type BioWorld = GtdWorld & { bio?: Bio };
const path = (name: string) => `People/${name}.md`;
const person = (name: string) => ({ source: 'vault', id: path(name) });
const sources = [{ title: 'Board', url: 'https://example.org/profile/synthetic' }];
const harness = (world: BioWorld) => world.bio!.installation.host.harness;
let clock: number | undefined;

Given('an installation with the People note {string}', async function (this: BioWorld, name: string) {
  const bio: Bio = { sent: [], installation: undefined as never };
  bio.installation = new Installation({
    rpc: call => {
      if (call.pluginId !== 'obsidian' || call.method !== 'savePersonBio') return undefined;
      bio.sent.push({ expectedHash: call.input.expectedHash, bio: call.input.bio });
      const replace = bio.nextSave;
      bio.nextSave = undefined;
      return replace?.(call.input);
    },
    dependencies: { researchBio: (async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources })) as never },
  });
  this.bio = bio;
  bio.installation.folders.push('People');
  bio.installation.notes.set(path(name), '---\norganization: Example Co\n---\n');
  await bio.installation.imported();
});
After({ tags: '@bio-saves' }, async function (this: BioWorld) {
  if (clock !== undefined) { mock.timers.reset(); clock = undefined; }
  await this.bio?.installation.host.harness.lifecycle.dispose();
});

Given('he has drafted a bio for {string} and edited it to {string}', async function (this: BioWorld, name: string, text: string) {
  const draft = await harness(this).behavior.callRpc('draftPersonBio', person(name)) as { outcome: string; draftId: string };
  assert.equal(draft.outcome, 'draft');
  Object.assign(this.bio!, { draftId: draft.draftId, text, drafted: sha(this.bio!.installation.notes.get(path(name))!) });
});
async function save(world: BioWorld) {
  const bio = world.bio!;
  bio.answer = await harness(world).behavior.callRpc('savePersonBio',
    { ...person('Alex Example'), draftId: bio.draftId, text: bio.text, operationId: randomUUID() }) as Saved;
}
When('he saves the bio', async function (this: BioWorld) { await save(this); });
When('he saves the bio again', async function (this: BioWorld) { await save(this); });
When('he saves the bio and Obsidian is busy', async function (this: BioWorld) {
  this.bio!.nextSave = input => ({ operationId: input.operationId, outcome: 'not_saved', reason: 'busy' });
  await save(this);
});
When('he saves the bio and Obsidian does not confirm it', async function (this: BioWorld) {
  this.bio!.nextSave = input => ({ operationId: input.operationId, outcome: 'uncertain' });
  await save(this);
});
When('he saves the bio and Obsidian writes it but its answer is lost', async function (this: BioWorld) {
  const installation = this.bio!.installation;
  this.bio!.nextSave = async input => { await standIn(installation, 'savePersonBio', input); throw new Error('Synthetic lost answer'); };
  await save(this);
});
Given('Obsidian is busy for the next bio save', function (this: BioWorld) {
  this.bio!.nextSave = input => ({ operationId: input.operationId, outcome: 'not_saved', reason: 'busy' });
});
When('GTD\'s vault setting names no vault', async function (this: BioWorld) {
  await harness(this).behavior.setSettings({ vaultId: '__none__' });
});
When('GTD\'s vault setting names the vault again', async function (this: BioWorld) {
  await harness(this).behavior.setSettings({ vaultId: 'vault' });
});
When('someone edits the People note {string} in Obsidian', function (this: BioWorld, name: string) {
  const notes = this.bio!.installation.notes;
  notes.set(path(name), notes.get(path(name))! + '\nMet at the fete.\n');
});
When('{int} minutes pass', function (this: BioWorld, minutes: number) {
  if (clock === undefined) { clock = Date.now(); mock.timers.enable({ apis: ['Date'], now: clock }); }
  clock += minutes * 60_000;
  mock.timers.setTime(clock);
});

Then('he is told {string}', function (this: BioWorld, words: string) {
  assert.equal(bioSaveWords(this.bio!.answer!), words);
  // Words that say to save again come with Save offered again; none other do.
  assert.equal(bioRetryable(this.bio!.answer!), /save again|Save it again/.test(words));
});
Then('he is told the save is unconfirmed, with its receipt', function (this: BioWorld) {
  const { answer } = this.bio!;
  assert.equal(answer!.outcome, 'uncertain');
  assert.equal(bioSaveWords(answer!), `Save unconfirmed. Check Obsidian receipt ${answer!.operationId}. Your text is still here to copy.`);
});
Then('he is not offered to save it again', function (this: BioWorld) {
  assert.equal(bioRetryable(this.bio!.answer!), false);
});
Then('Obsidian was asked to save the bio {int} times, each at the version the bio was drafted from', function (this: BioWorld, times: number) {
  const { sent, drafted, text } = this.bio!;
  assert.deepEqual(sent, Array.from({ length: times }, () => ({ expectedHash: drafted, bio: text })));
});
const bioOf = (world: BioWorld, name: string) => world.bio!.installation.notes.get(path(name))!;
Then('the Bio section of the People note {string} holds {string}', function (this: BioWorld, name: string, text: string) {
  assert.match(bioOf(this, name), new RegExp(`\\n## Bio\\n\\n${text.replace(/[.]/g, '\\.')}\\n`));
});
Then('the Bio section of the People note {string} holds {string} once', function (this: BioWorld, name: string, text: string) {
  assert.equal(bioOf(this, name).split(text).length, 2);
  assert.equal(bioOf(this, name).split('## Bio').length, 2);
});
Then('the People note {string} has no Bio section', function (this: BioWorld, name: string) {
  assert.doesNotMatch(bioOf(this, name), /## Bio/);
});

// The tool: an agent's call, with the review forms he answers in the thread.
async function nextForm(world: BioWorld) {
  for (let tries = 0; tries < 1000; tries++) {
    const pending = harness(world).inspection.pendingInteractions.find(form => form.id !== world.bio!.form);
    if (pending) { world.bio!.form = pending.id; return pending; }
    await setImmediate();
  }
  assert.fail('Expected a review form');
}
When('an agent drafts a bio for {string}', async function (this: BioWorld, name: string) {
  const bio = this.bio!;
  bio.tool = harness(this).behavior.callAgentTool('gtd_draft_person_bio', person(name), { threadId: 'operator' })
    .then(result => { bio.toolAnswer = result; return result; });
  await nextForm(this);
});
When('an agent drafts a bio for {string} and he submits {string}', async function (this: BioWorld, name: string, text: string) {
  const bio = this.bio!;
  bio.tool = harness(this).behavior.callAgentTool('gtd_draft_person_bio', person(name), { threadId: 'operator' })
    .then(result => { bio.toolAnswer = result; return result; });
  harness(this).behavior.submitInteraction((await nextForm(this)).id, text);
});
When('he submits {string}', async function (this: BioWorld, text: string) {
  const pending = harness(this).inspection.pendingInteractions.find(form => form.id === this.bio!.form);
  assert.ok(pending, 'Expected the open review form');
  harness(this).behavior.submitInteraction(pending.id, text);
});
Then('the review form shows him {string} with {string}, and Save bio is {word}', async function (this: BioWorld, text: string, words: string, offered: string) {
  const { payload } = await nextForm(this);
  const { notSaved, ...form } = payload as { text: string; sources: unknown; notSaved: Saved };
  assert.deepEqual(form, { text, sources });
  assert.equal(bioSaveWords(notSaved), words);
  assert.equal(bioRetryable(notSaved), offered === 'offered');
});
Then('the agent has no answer yet', async function (this: BioWorld) {
  for (let turn = 0; turn < 20; turn++) await setImmediate();
  assert.equal(this.bio!.toolAnswer, undefined);
});
When('he closes the review form', function (this: BioWorld) {
  harness(this).behavior.cancelInteraction(this.bio!.form!);
});
const toolAnswer = async (world: BioWorld) => {
  const result = await world.bio!.tool!;
  assert.equal(result.isError, undefined);
  assert.equal(result.content.length, 1);
  return { text: result.content[0].text as string, answer: JSON.parse(result.content[0].text) };
};
Then('the agent is told the bio was saved, and not his text', async function (this: BioWorld) {
  const { text, answer } = await toolAnswer(this);
  assert.deepEqual(Object.keys(answer).sort(), ['operationId', 'outcome']);
  assert.equal(answer.outcome, 'saved_locally_pending_sync');
  assert.doesNotMatch(text, /Alex paints/);
});
Then('the agent is told the People note changed, and not his text', async function (this: BioWorld) {
  const { text, answer } = await toolAnswer(this);
  assert.deepEqual({ ...answer, operationId: 'X' }, { operationId: 'X', outcome: 'not_saved', reason: 'changed' });
  assert.doesNotMatch(text, /Alex paints/);
});
