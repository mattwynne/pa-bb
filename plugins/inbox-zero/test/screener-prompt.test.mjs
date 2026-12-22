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
      assert.match(section, /verified no_clear_match for this Topic with complete GTD coverage/);
      assert.match(section, /missing Association, unavailable or incomplete inventory, ambiguity, uncaptured work or an owner's removal is neutral/);
      assert.match(section, /Never force a match or carry the finding over to another Topic/);
      assert.match(section, /Require independent evidence before recommending disposal/);
      assert.match(section, /Trash when it conflicts with the Plan's archive scope or a hold/);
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
  assert.match(section, /associationState.*no_clear_match.*discovery\.inventoryComplete/);
  assert.match(section, /unavailable or incomplete lookup.*owner's removal as neutral/);
  assert.match(section, /repeated promotions from a verified list the owner has said they no longer want can justify advising unsubscribe/);
  assert.match(section, /personal referral from a known contact or a verified renewal with a deadline can be useful with no GTD match/);
  assert.match(section, /Keep normal GTD matching and handling in other Mailboxes/);
  assert.match(section, /without archiving the same email or moving held mail/);
  assert.match(section, /unsubscribe and new standing rules that require separate authorization as advice/);
});
