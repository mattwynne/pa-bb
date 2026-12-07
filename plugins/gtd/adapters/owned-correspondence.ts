import type { z } from 'zod';
import { linkLimit, type projectCorrespondence } from '../core/correspondence.ts';
import type { Conversation } from '../domain/shadow.ts';

export function conversationRows(value: z.output<typeof projectCorrespondence>): Conversation[] {
  return [
    ...value.active.links.map(link => ({ ...link, status: 'active' as const })),
    ...value.archived.links.map(link => ({ ...link, status: 'archived' as const })),
    ...value.snoozed.links.map(link => ({ ...link, status: 'snoozed' as const })),
  ];
}

export function correspondenceView(rows: readonly Conversation[]): z.output<typeof projectCorrespondence> | null {
  const active = rows.flatMap(row => row.status === 'active' ? [{ title: row.title, url: row.url }] : []);
  const archived = rows.flatMap(row => row.status === 'archived' ? [{ title: row.title, url: row.url }] : []);
  const snoozed = rows.flatMap(row => row.status === 'snoozed' ? [{ title: row.title, url: row.url, returnDate: row.returnDate }] : []);
  if ([active, archived, snoozed].some(section => section.length > linkLimit)) return null;
  snoozed.sort((left, right) => left.returnDate.localeCompare(right.returnDate));
  return { active: { links: active, incomplete: false }, archived: { links: archived, incomplete: false },
    snoozed: { links: snoozed, incomplete: false } };
}
