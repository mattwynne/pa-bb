import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';
import { bullet } from '../domain/conversation-note.ts';
import { mailProvider } from '../domain/mail-links.ts';
import { areaNoteBudget } from '../application/correspondence-operations.ts';
export { areaMailBudget, areaNoteBudget, lookupAreaCorrespondence } from '../application/correspondence-operations.ts';
export { correspondenceDate, mailProvider } from '../domain/mail-links.ts';

export const correspondenceLink = z.object({ title: z.string().min(1).max(1024), url: z.string().min(1).max(2048) }).strict();
export const correspondenceLinks = z.object({ links: z.array(correspondenceLink) }).strict();
export const returnDate = z.iso.date().refine(date => !date.startsWith('0000-')).describe('Local calendar date in YYYY-MM-DD form. Ask the user if they did not give a date.');
export const snoozedLinks = correspondenceLinks.extend({
  links: z.array(correspondenceLink.extend({ returnDate })),
});
/** A Project's conversations, and why its note does not show them, if it waits. Archived has no limit. */
export const projectCorrespondence = z.object({ active: correspondenceLinks, archived: z.object({ links: z.array(correspondenceLink) }).strict(), snoozed: snoozedLinks,
  notUpdated: z.object({ id: z.string(), reason: z.string().max(64) }).strict().optional() }).strict();
export const correspondenceSections = { active: 'Active conversations', archived: 'Archived conversations',
  snoozed: 'Snoozed conversations' } as const;
export const mailStatus = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), unread: z.number().int().min(0).max(500),
    sender: z.string().max(320).nullable(), latestAt: z.iso.datetime().nullable(),
    threadKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    identity: z.object({ provider: z.literal('fastmail'), accountId: z.string().regex(/^u[0-9a-f]{8}$/),
      threadId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/) }).strict().optional() }).strict(),
  z.object({ status: z.enum(['unsupported', 'account_missing', 'account_mismatch', 'not_found', 'incomplete', 'unavailable']) }).strict(),
]);
export const correspondenceStatus = z.array(z.object({ url: correspondenceLink.shape.url, mail: mailStatus }).strict());
export type MailStatus = z.infer<typeof mailStatus>;


type Entry = { title: string; url: string; returnDate?: string; line: string };
/**
 * A conversation section's entries, as Obsidian's link reader reads them: unordered bullets of one inline link each,
 * with the line each takes. `null` when the section holds anything else or a duplicate link.
 */
export function sectionEntries(text: string, dated: boolean): Entry[] | null {
  const entries: Entry[] = [];
  for (const block of fromMarkdown(text).children) {
    if (block.type !== 'list' || block.ordered) return null;
    for (const item of block.children) {
      const paragraph = item.children[0];
      const link = paragraph?.type === 'paragraph' && paragraph.children.length === 1 ? paragraph.children[0] : undefined;
      if (item.children.length !== 1 || link?.type !== 'link' || link.children.some(part => part.type !== 'text')) return null;
      const title = link.children.map(part => part.type === 'text' ? part.value : '').join('').replace(/\s+/g, ' ').trim();
      const date = dated ? returnDate.safeParse(link.title).data : undefined;
      const start = item.position?.start.offset, end = item.position?.end.offset;
      if (!correspondenceLink.safeParse({ title, url: link.url }).success || (dated && !date) || start === undefined || end === undefined ||
          entries.some(entry => entry.url === link.url)) return null;
      const newline = text.indexOf('\n', end);
      entries.push({ title, url: link.url, ...(date && { returnDate: date }),
        line: text.slice(text.lastIndexOf('\n', start - 1) + 1, newline < 0 ? text.length : newline).replace(/\r$/, '') });
    }
  }
  return entries;
}

/** The section with these entries, in this order. An entry the note already has, here or in `moved`, keeps its line as written. */
export function renderSection(current: string, wanted: Omit<Entry, 'line'>[], dated: boolean, moved: Entry[] = []) {
  const lines = new Map([...moved, ...sectionEntries(current, dated) ?? []].map(entry => [entry.url, entry]));
  return wanted.map(row => {
    const kept = lines.get(row.url);
    return kept && kept.title === row.title && kept.returnDate === row.returnDate ? kept.line : bullet(row);
  }).join('\n');
}

export function uniqueConversations<T extends { url: string }>(links: T[], mail: ReadonlyMap<string, MailStatus>) {
  const seen = new Set<string>();
  return links.filter(({ url }) => {
    const result = mail.get(url);
    if (mailProvider(url) !== 'fastmail' || result?.status !== 'ok' || !result.threadKey) return true;
    if (seen.has(result.threadKey)) return false;
    seen.add(result.threadKey);
    return true;
  });
}

export const areaMailStatus = z.array(z.object({
  id: z.string().min(1).max(1024),
  state: z.enum(['unread', 'incomplete', 'clear']),
}).strict()).max(areaNoteBudget);
