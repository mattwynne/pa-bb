import { z } from 'zod';

export const relationshipsHeading = 'relationships';
export const relationshipTable = '| Person | Role |\n| --- | --- |';

export function isPersonNotePath(path: string, peopleFolder: string) {
  const prefix = peopleFolder + '/';
  return path.startsWith(prefix) && path.endsWith('.md') && !path.slice(prefix.length).includes('/');
}

export const personPath = z.string().max(1024).refine(path =>
  path.endsWith('.md') && path.split('/').length > 1 &&
  path.split('/').every(part => part && part === part.trim() && part !== '.' && part !== '..') &&
  !/[\\|#\[\]\x00-\x1f\x7f]/u.test(path),
).describe('Exact Obsidian Markdown path under the selected source’s People folder.');
const role = z.string().trim().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
export const relationshipRow = z.object({ person: personPath, name: z.string(), role }).strict();
const identity = z.object({ person: personPath }).strict();
export const relationshipChanges = z.array(z.discriminatedUnion('operation', [
  identity.extend({ operation: z.literal('set'), role }),
  identity.extend({ operation: z.literal('remove') }),
])).min(1).max(25).refine(changes => new Set(changes.map(change => change.person)).size === changes.length,
  'Supply at most one change per person.');
export type RelationshipChange = z.output<typeof relationshipChanges>[number];

const tableRow = /^\s{0,3}\|((?:\\.|[^|\\])*)\|((?:\\.|[^|\\])*)\|[ \t]*$/u;
const wikiLink = /^\[\[([^|\[\]\\]+)(?:\\\|([^\[\]]+))?\]\]$/u;
const divider = /^:?-{3,}:?$/u;
const unescape = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/gu, '$1');
const escapeRole = (text: string) => text.replace(/[\\|`*_~[\]<>!&]/gu, '\\$&');

// Keep the original cells and row text so an edit preserves unrelated rows and link aliases.
export function parseRelationships(section: string, peopleFolder: string) {
  const prefix = peopleFolder.slice(0, peopleFolder.lastIndexOf('/') + 1);
  if (!section.trim()) return { header: relationshipTable, prefix, rows: [] };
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
    const name = link[2] ? unescape(link[2]) : person.split('/').at(-1)!.slice(0, -3);
    const row = relationshipRow.safeParse({ person, name, role: unescape(cells[2].trim()) });
    if (!row.success || !person.startsWith(peopleFolder + '/') || seen.has(person)) return null;
    seen.add(person);
    rows.push({ ...row.data, cell: cells[1].trim(), line });
  }
  return { header: title + '\n' + rule, prefix, rows };
}

export function editRelationships(table: NonNullable<ReturnType<typeof parseRelationships>>, changes: RelationshipChange[]) {
  const rows = new Map(table.rows.map(row => [row.person, row.line]));
  const existing = new Map(table.rows.map(row => [row.person, row]));
  let changed = false;
  for (const change of changes) {
    if (change.operation === 'remove') {
      if (rows.delete(change.person)) changed = true;
    } else {
      const current = existing.get(change.person);
      if (current?.role === change.role) continue;
      const cell = current?.cell ?? `[[${change.person.slice(table.prefix.length)}]]`;
      rows.set(change.person, `| ${cell} | ${escapeRole(change.role)} |`);
      changed = true;
    }
  }
  return changed ? [table.header, ...rows.values()].join('\n') : null;
}
