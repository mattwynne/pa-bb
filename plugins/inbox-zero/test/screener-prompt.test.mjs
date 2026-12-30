import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { preparePrompt } from '../deck-prompts.ts';

const covered = [{ conversationId: 'Tsynthetic', emailIds: ['Msynthetic'] }];
const guidance = /For each Screener Topic you prepare or refresh[^\n]+/;

test('Screener relevance guidance reaches fresh and refreshed Plans in both Screener paths', () => {
  for (const folder of ['Screener', 'Inbox/Screener']) {
    for (const binding of [{}, { refreshId: 'synthetic-refresh' }]) {
      const prompt = preparePrompt('synthetic', folder, 'synthetic-plan', covered, binding);
      const section = prompt.match(guidance)?.[0];
      assert.ok(section, folder);
      assert.match(section, /Assess relevance in Screener and Shared senders in Screener/);
      assert.match(prompt, /wait for explicit approval/);
    }
  }
});

test('Inbox and other Mailboxes keep standard preparation, including during refresh', () => {
  for (const folder of ['Inbox', 'Feed', 'Paperwork', 'Screener archive']) {
    const prompt = preparePrompt('synthetic', folder, 'synthetic-plan', covered, { refreshId: 'synthetic-refresh' });
    assert.doesNotMatch(prompt, guidance);
    assert.match(prompt, /inbox_review_match_candidates/);
  }
});

test('Screener skill grounds the advice in contrasting synthetic cases and limits effects', () => {
  const skill = readFileSync(new URL('../skills/inbox-review/SKILL.md', import.meta.url), 'utf8');
  const section = skill.split('### Assess relevance in Screener\n')[1]?.split('\n### ')[0];
  assert.ok(section);
  assert.match(section, /discovery\.freshFindingTopicIds.*associationState.*no_clear_match/);
  assert.match(section, /unavailable or incomplete lookup.*owner's removal as neutral/);
  assert.match(section, /repeated promotions from a verified list the owner has said they no longer want can justify advising unsubscribe/);
  assert.match(section, /personal referral from a known contact or a verified renewal with a deadline can be useful with no GTD match/);
  assert.match(section, /Keep normal GTD matching and handling in other Mailboxes/);
  assert.match(section, /without archiving the same email or moving held mail/);
  assert.match(section, /unsubscribe and new standing rules that require separate authorization as advice/);
});

test('preparation and review start with responsibility even for completed work', () => {
  const skill = readFileSync(new URL('../skills/inbox-review/SKILL.md', import.meta.url), 'utf8');
  for (const guidance of [preparePrompt('synthetic', 'Inbox', 'fixture', covered), skill]) {
    assert.match(guidance, /First identify all plausible Areas.*responsibility.*Standard.*People relationships[\s\S]*Then check Projects including Done.*areaIds/);
    assert.match(guidance, /applicableAreaIds/);
    assert.match(guidance, /unassigned Project/);
    assert.match(guidance, /If no(?:ne| Project) fits, match .*Area/);
    assert.match(guidance, /handling and routing separate from Association/);
    assert.doesNotMatch(guidance, /then consider an Area only|Projects including Done, then Areas/);
  }
  assert.match(skill, /past swimming course belongs to Family/);
});
