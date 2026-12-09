import { z } from 'zod';

export const relationshipsHeading = 'relationships';
export const relationshipTable = '| Person | Role |\n| --- | --- |';

export function isPersonNotePath(path: string, peopleFolder: string) {
  const prefix = peopleFolder + '/';
  return path.startsWith(prefix) && path.endsWith('.md') && !path.slice(prefix.length).includes('/');
}

export const personRef = z.string().min(1).max(1024).refine(ref => !/[\\|#\[\]\x00-\x1f\x7f]/u.test(ref))
  .describe('A Person ID from GTD, or the exact Markdown path of a note directly in the People folder.');
const role = z.string().trim().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
const identity = z.object({ person: personRef }).strict();
export const relationshipChanges = z.array(z.discriminatedUnion('operation', [
  identity.extend({ operation: z.literal('set'), role }),
  identity.extend({ operation: z.literal('remove') }),
])).min(1).max(25).refine(changes => new Set(changes.map(change => change.person)).size === changes.length,
  'Supply at most one change per person.');

const tableRow = /^\s{0,3}\|((?:\\.|[^|\\])*)\|((?:\\.|[^|\\])*)\|[ \t]*$/u;
const wikiLink = /^\[\[([^|\[\]\\]+)(?:\\\|([^\[\]]+))?\]\]$/u;
const divider = /^:?-{3,}:?$/u;
const unescape = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/gu, '$1');
const escapeRole = (text: string) => text.replace(/[\\|`*_~[\]<>!&]/gu, '\\$&');

/** Read a Relationships table exactly, keeping each row's text, or `null`. An empty section has no rows. */
export function parseRelationships(section: string, peopleFolder: string) {
  const prefix = peopleFolder.slice(0, peopleFolder.lastIndexOf('/') + 1);
  if (!section.trim()) return { header: relationshipTable, rows: [] };
  const [title, rule, ...lines] = section.split(/\r?\n/u);
  const columns = tableRow.exec(title);
  const alignment = tableRow.exec(rule ?? '');
  if (columns?.[1].trim().toLowerCase() !== 'person' || columns[2].trim().toLowerCase() !== 'role' ||
      !alignment || !alignment.slice(1).every(cell => divider.test(cell.trim()))) return null;
  const seen = new Set<string>();
  const rows = [];
  for (const line of lines) {
    const cells = tableRow.exec(line);
    const link = cells && wikiLink.exec(cells[1].trim());
    if (!cells || !link) return null;
    const target = prefix + link[1];
    const person = target.endsWith('.md') ? target : target + '.md';
    const parsed = role.safeParse(unescape(cells[2].trim()));
    if (!parsed.success || person.length > 1024 || !person.startsWith(peopleFolder + '/') || seen.has(person)) return null;
    seen.add(person);
    rows.push({ person, role: parsed.data, cell: cells[1].trim(), line });
  }
  return { header: title + '\n' + rule, rows };
}

/**
 * The table GTD would write: the header the note had, then each row in order. An imported row keeps its line while
 * its role is unchanged and its link text always; a new row links the People note by path.
 */
export function renderRelationships(baseline: string, peopleFolder: string,
  rows: { path: string; role: string; cell: string | null; line: string | null }[]) {
  const table = parseRelationships(baseline, peopleFolder);
  if (!rows.length) return table?.rows.length ? table.header : '';
  const prefix = peopleFolder.slice(0, peopleFolder.lastIndexOf('/') + 1);
  return [table?.header ?? relationshipTable, ...rows.map(row => row.line ??
    `| ${row.cell ?? `[[${row.path.slice(prefix.length, -3)}]]`} | ${escapeRole(row.role)} |`)].join('\n');
}

/**
 * Whether two Relationships sections say the same thing. A table with no rows is the same as no table, and links to
 * notes `person` names as the same Person, such as a note before and after a rename, are the same link.
 */
export function sameRelationships(a: string, b: string, peopleFolder: string, person: (path: string) => string | undefined = () => undefined) {
  const normal = (text: string) => {
    const trimmed = text.replace(/\r\n?/gu, '\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/gu, '');
    const table = parseRelationships(trimmed, peopleFolder);
    if (!table) return trimmed;
    if (!table.rows.length) return '';
    return [table.header, ...table.rows.map(row => {
      const id = person(row.person);
      return id ? row.line.replace(row.cell, row.cell.replace(/^\[\[[^|\[\]\\]+/u, '[[' + id)) : row.line;
    })].join('\n');
  };
  return normal(a) === normal(b);
}
