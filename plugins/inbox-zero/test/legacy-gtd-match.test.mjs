import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyGtdMatch, legacyEventQuery } from '../legacy-gtd-match.ts';
import { brief, href, inlineBrief, inlineSteps, inventory, legacyTranscript, target, title } from './legacy-gtd-fixture.mjs';

const plan = { accountId: 'synthetic', conversationId: 'Tstudio', topicId: 'topic-legacy', brief, evidenceIds: ['Mstudio'],
  covered: [{ conversationId: 'Tstudio', emailIds: ['Mstudio'] }] };

test('a bounded original Preparation can corroborate a differently titled Project without saved correspondence', () => {
  assert.equal(legacyEventQuery.order, 'asc');
  assert.equal(legacyEventQuery.limit, '96');
  assert.deepEqual(legacyGtdMatch(legacyTranscript(plan), plan, inventory), {
    state: 'matched', target, inventoryRevision: inventory.revision, evidenceIds: ['Mstudio'],
  });
});

test('the original inline legacy link and targeted Checklist recover the exact Project', () => {
  const saved = { ...plan, brief: inlineBrief };
  const events = legacyTranscript(saved, { inline: true });
  assert.deepEqual(legacyGtdMatch(events, saved, inventory), {
    state: 'matched', target, inventoryRevision: inventory.revision, evidenceIds: ['Mstudio'],
  });
});

test('each directed Checklist action corroborates the inline Project on its own', () => {
  const saved = { ...plan, brief: inlineBrief };
  for (const content of inlineSteps) {
    const events = legacyTranscript(saved, { inline: true, steps: [content] });
    assert.deepEqual(legacyGtdMatch(events, saved, inventory)?.target, target);
  }
});

test('an inline link cannot supply intent when the surrounding evidence is weak or contrary', () => {
  const link = '[Onboard with Lantern Arts](<' + href + '>)';
  for (const text of [
    'For background, see ' + link + '.',
    'This is not work for ' + link + '.',
    'This work belongs outside ' + link + '.',
    'The earlier message said “Use ' + link + '.”',
    'The earlier message said "Use ' + link + '."',
    '> The older plan said to use ' + link + '.',
    'Use ' + link + '. If needed see [this Area](/plugins/gtd/areas/other).',
  ]) {
    const candidate = { ...plan, brief: text };
    assert.equal(legacyGtdMatch(legacyTranscript(candidate, { inline: true }), candidate, inventory), undefined, text);
  }
  for (const steps of [
    ['Draft a reply to the organiser.'],
    ['Review notes about Onboard with Lantern Arts.'],
    ['Save the booking on Onboard with Lantern Arts or file it elsewhere.'],
    [inlineSteps[0], 'Do not save the booking on Onboard with Lantern Arts.'],
    [inlineSteps[0], 'Avoid filing this message on Onboard with Lantern Arts.'],
  ]) {
    const candidate = { ...plan, brief: inlineBrief };
    assert.equal(legacyGtdMatch(legacyTranscript(candidate, { inline: true, steps }), candidate, inventory), undefined, steps.join(' '));
  }
});

test('a shortened ACP label qualifies only with the group tool’s exact inputs and result', () => {
  const events = legacyTranscript(plan);
  const selection = events.find(event => event.data.item?.tool === 'inbox_review_select_group').data.item;
  selection.tool = 'inbox_review_select';
  assert.deepEqual(legacyGtdMatch(events, plan, inventory)?.target, target);
  selection.arguments = { sessionId: 'different-selection' };
  assert.equal(legacyGtdMatch(events, plan, inventory), undefined);
});

test('each part of the original Preparation requires successful and exact provenance', () => {
  const tool = (events, name) => events.find(event => event.data.item?.tool === name).data.item;
  for (const [name, change] of Object.entries({
    'ordinary user prompt': events => delete events[0].data.input[0].visibility,
    'other account': events => { events[0].data.input[0].text = events[0].data.input[0].text.replace('synthetic', 'other'); },
    'later readiness': events => { events.at(-2).scope = { kind: 'turn', turnId: 'turn-later' }; },
    'other accepted request': events => { events[2].data.clientRequestId = 'creq_other'; },
    'failed turn': events => { events.at(-1).data.status = 'failed'; },
    'lost end of turn': events => { events.pop(); },
    'unrelated MCP provider': events => { tool(events, 'gtd_resolve_detail_link').server = 'tool-lookalike'; },
    'nested GTD tool': events => { tool(events, 'gtd_resolve_detail_link').parentToolCallId = 'subagent'; },
    'failed GTD tool': events => { tool(events, 'gtd_resolve_detail_link').result.isError = true; },
    'old or different canonical href': events => { tool(events, 'gtd_resolve_detail_link').result = JSON.stringify({ title, href: href + 'other' }); },
    'different prepared brief': events => { tool(events, 'inbox_review_plan_ready').arguments = { brief: 'Different saved text' }; },
    'different Topic': events => { tool(events, 'inbox_review_select_group').result =
      JSON.stringify({ covered: plan.covered, discovery: { topics: [{ id: 'other-topic' }] } }); },
    'several Topics': events => { tool(events, 'inbox_review_select_group').result =
      JSON.stringify({ covered: plan.covered, discovery: { topics: [{ id: plan.topicId }, { id: 'other-topic' }] } }); },
    'no step targets the Project': events => { tool(events, 'todo_write').arguments = { todos: [{ content: 'Check the room capacity.' }] }; },
    'mere mention in a step': events => { tool(events, 'todo_write').arguments = { todos: [{ content: 'Review notes about Onboard with Lantern Arts.' }] }; },
    'no Checklist available': events => { tool(events, 'inbox_review_plan_ready').result = JSON.stringify({ ready: true, available: false }); },
  })) {
    const events = legacyTranscript(plan);
    change(events);
    assert.equal(legacyGtdMatch(events, plan, inventory), undefined, name);
  }
});

test('context-only links, quoted declarations, competing links and stale candidates leave the Topic unresolved', () => {
  for (const text of [
    `For context, see [${title}](${href}).`,
    '> ' + brief.split('\n\n').at(-1),
    '```\n\n' + brief + '\n\n```',
    brief + '\n\nOther option [Archives](/plugins/gtd/projects/other).',
  ]) {
    const candidate = { ...plan, brief: text };
    assert.equal(legacyGtdMatch(legacyTranscript(candidate), candidate, inventory), undefined);
  }
  for (const current of [
    { ...inventory, complete: false },
    { ...inventory, entries: [] },
    { ...inventory, entries: [{ ...target, title: 'Other project' }] },
    { ...inventory, entries: [...inventory.entries, { ...target, id: 'duplicate', title }] },
  ]) assert.equal(legacyGtdMatch(legacyTranscript(plan), plan, current), undefined);
});
