import { fromMarkdown } from 'mdast-util-from-markdown';
import { z } from 'zod';

export const correspondenceLink = z.object({ title: z.string().min(1).max(1024), url: z.string().min(1).max(2048) }).strict();
export const linkLimit = 40;
export const correspondenceLinks = z.object({ links: z.array(correspondenceLink).max(linkLimit) }).strict();
export const returnDate = z.iso.date().refine(date => !date.startsWith('0000-')).describe('Local calendar date in YYYY-MM-DD form. Ask the user if they did not give a date.');
export const snoozedLinks = correspondenceLinks.extend({
  links: z.array(correspondenceLink.extend({ returnDate })).max(linkLimit),
});
/** A Project's conversations, and why its note does not show them, if it waits. */
export const projectCorrespondence = z.object({ active: correspondenceLinks, archived: correspondenceLinks, snoozed: snoozedLinks,
  notUpdated: z.object({ id: z.string(), reason: z.string().max(64) }).strict().optional() }).strict();
export const correspondenceSections = { active: 'Active conversations', archived: 'Archived conversations',
  snoozed: 'Snoozed conversations' } as const;
const historicalPacific = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Vancouver',
  year: 'numeric', month: '2-digit', day: '2-digit' });
const permanentPacificFrom = Date.UTC(2026, 2, 8, 10);
export const correspondenceDate = (now: number) => now < permanentPacificFrom
  ? historicalPacific.format(now)
  : new Date(now - 7 * 60 * 60_000).toISOString().slice(0, 10);
export const mailStatus = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), unread: z.number().int().min(0).max(500),
    sender: z.string().max(320).nullable(), latestAt: z.iso.datetime().nullable(),
    threadKey: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(),
  z.object({ status: z.enum(['unsupported', 'account_missing', 'account_mismatch', 'not_found', 'incomplete', 'unavailable']) }).strict(),
]);
export const correspondenceStatus = z.array(z.object({ url: correspondenceLink.shape.url, mail: mailStatus }).strict()).max(linkLimit);
export type MailStatus = z.infer<typeof mailStatus>;

export function mailProvider(value: string) {
  if (/[\x00-\x20\x7f\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.origin === 'https://mail.google.com' && url.pathname.startsWith('/mail/')) return 'gmail';
    if (url.origin === 'https://app.fastmail.com' && url.pathname.startsWith('/mail/')) return 'fastmail';
    return null;
  } catch { return null; }
}

const supportsMailLookup = (url: string) => mailProvider(url) !== null;

type Entry = { title: string; url: string; returnDate?: string; line: string };
/**
 * A conversation section's entries, as Obsidian's link reader reads them: unordered bullets of one inline link each,
 * with the line each takes. `null` when the section holds anything else, a duplicate link or more than the limit.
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
          entries.length >= linkLimit || entries.some(entry => entry.url === link.url)) return null;
      const newline = text.indexOf('\n', end);
      entries.push({ title, url: link.url, ...(date && { returnDate: date }),
        line: text.slice(text.lastIndexOf('\n', start - 1) + 1, newline < 0 ? text.length : newline).replace(/\r$/, '') });
    }
  }
  return entries;
}

const bullet = ({ title, url, returnDate }: Omit<Entry, 'line'>) => '- [' + title.replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, '\\$&') +
  '](<' + url.replaceAll('&', '\\&') + '>' + (returnDate ? ' "' + returnDate + '"' : '') + ')';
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

export async function lookupCorrespondence(
  links: z.infer<typeof correspondenceLinks>['links'],
  lookup: (url: string) => Promise<MailStatus>,
  signal: AbortSignal,
) {
  const rows: z.infer<typeof correspondenceStatus> = new Array(links.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, links.length) }, async () => {
    while (next < links.length) {
      signal.throwIfAborted();
      const index = next++;
      const { url } = links[index]!;
      rows[index] = { url, mail: supportsMailLookup(url) ? await lookup(url) : { status: 'unsupported' } };
    }
  }));
  return rows;
}

export const areaNoteBudget = 12;
export const areaMailBudget = 16;
export const areaMailStatus = z.array(z.object({
  id: z.string().min(1).max(1024),
  state: z.enum(['unread', 'incomplete', 'clear']),
}).strict()).max(areaNoteBudget);

/** Each Project's mail state from its active conversations, within the budgets of Projects and lookups. */
export async function lookupAreaCorrespondence(
  projects: { id: string; links: z.infer<typeof correspondenceLink>[] | undefined }[],
  lookup: (url: string) => Promise<MailStatus>,
  signal: AbortSignal,
): Promise<z.infer<typeof areaMailStatus>> {
  const notes = projects.slice(0, areaNoteBudget);
  const selected = new Map<string, z.infer<typeof correspondenceLink>>();
  for (const link of notes.flatMap(note => note.links ?? [])) {
    if (selected.size >= areaMailBudget) break;
    if (supportsMailLookup(link.url)) selected.set(link.url, link);
  }
  const status = new Map((await lookupCorrespondence([...selected.values()], lookup, signal))
    .map(row => [row.url, row.mail]));
  return notes.map(({ id, links }) => {
    const results = links?.map(link => status.get(link.url));
    if (results?.some(mail => mail?.status === 'ok' && mail.unread > 0)) return { id, state: 'unread' };
    if (!results || results.some(mail => mail?.status !== 'ok')) return { id, state: 'incomplete' };
    return { id, state: 'clear' };
  });
}
