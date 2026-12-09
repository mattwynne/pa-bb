import assert from 'node:assert/strict';
import test from 'node:test';
import { standardRefusal, standardText } from '../core/standard-section.ts';

// The drafts compared with the Obsidian plugin's section writer (replaceNoteSection) on copies of real Area notes.
// GTD never accepted a draft the writer refused. GTD refuses some drafts the writer accepts only when nothing follows the
// Standard section, and any heading named like a section GTD manages in the note (Standard, TODO, Relationships).
const drafts: [name: string, draft: string, verdict: 'accepted' | 'refused'][] = [
  ['plain text', 'Keep it tidy.', 'accepted'],
  ['paragraphs', 'One.\n\nTwo.', 'accepted'],
  ['level-three heading', '### Daily\n\nSweep.', 'accepted'],
  ['level-six heading', '###### Deep', 'accepted'],
  ['level-two heading', 'Sweep.\n\n## Notes', 'refused'],
  ['level-one heading', '# Top', 'refused'],
  ['TODO heading at level four', '#### TODO', 'refused'],
  ['Relationships heading at level three', '### Relationships', 'refused'],
  ['Standard heading at level three', '### Standard', 'refused'],
  ['unclosed backtick fence', '```\nunclosed', 'refused'],
  ['unclosed tilde fence', '~~~\nunclosed', 'refused'],
  ['closed fence', '```\ncode\n```', 'accepted'],
  ['unclosed HTML block', '<div>\n\nSweep.', 'refused'],
  ['closed HTML block', '<div>\nSweep.\n</div>', 'accepted'],
  ['unclosed HTML comment', '<!-- note', 'refused'],
  ['unclosed Obsidian comment', '%% note', 'refused'],
  ['closed Obsidian comment', '%% note %%', 'accepted'],
  ['setext level-one heading', 'Title\n===', 'refused'],
  ['setext level-two heading', 'Title\n---', 'refused'],
  ['list', '- one\n- two', 'accepted'],
  ['quote', '> quoted', 'accepted'],
  ['table', '| a | b |\n| --- | --- |\n| 1 | 2 |', 'accepted'],
  ['CRLF line endings', 'One.\r\nTwo.', 'accepted'],
  ['heading indented as code', '    ## code', 'accepted'],
  ['heading indented three spaces', '   ## heading', 'refused'],
  ['escaped heading', '\\## not a heading', 'accepted'],
  ['wiki link', '[[Areas/Home]]', 'accepted'],
  ['frontmatter-like block', '---\nfoo: bar\n---', 'refused'],
  ['thematic break', 'Above\n\n***\n\nBelow', 'accepted'],
  ['blank edges', '\n\n  \nMiddle\n\n', 'accepted'],
  ['empty', '', 'accepted'],
  ['16000 characters', 'x'.repeat(16000), 'accepted'],
  ['16001 characters', 'x'.repeat(16001), 'refused'],
  ['empty heading', '#', 'refused'],
  ['tag', '#tag', 'accepted'],
  ['non-ASCII', 'Café ✓', 'accepted'],
  ['leading tab', '\tTabbed', 'accepted'],
  ['trailing spaces', 'Line  \nNext', 'accepted'],
];

test('a Standard is refused exactly when Obsidian could not keep it in its own section', () => {
  const verdicts = drafts.map(([name, draft]) => [name, standardRefusal(draft) ? 'refused' : 'accepted']);
  assert.deepEqual(verdicts, drafts.map(([name, , verdict]) => [name, verdict]));
});

test('a Standard is stored as the writer stores it: LF line endings and no blank edge lines', () => {
  assert.equal(standardText('\r\n\nOne.\r\nTwo.\n  \n'), 'One.\nTwo.');
});
