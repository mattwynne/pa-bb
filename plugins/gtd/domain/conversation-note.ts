type Line = { title: string; url: string; returnDate?: string };

/** A conversation as GTD writes it in a note section: one bullet of one link, a snoozed one with its date as the link title. */
export const bullet = ({ title, url, returnDate }: Line) => '- [' + title.replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, '\\$&') +
  '](<' + url.replaceAll('&', '\\&') + '>' + (returnDate ? ' "' + returnDate + '"' : '') + ')';

/**
 * The conversations the note shows: every active and snoozed one, and the newest archived ones, at most 40 and within
 * 15,000 characters as GTD writes them. Obsidian reads and writes a section of at most 16,000; the rest is room for lines
 * the owner wrote a little longer. The others stay in GTD only.
 */
export function shownInNote<T extends Line & { state: string }>(list: T[]): T[] {
  const archived = list.filter(row => row.state === 'archived');
  let from = archived.length, size = 0;
  while (from > 0 && archived.length - from < 40 && (size += bullet(archived[from - 1]!).length + 1) <= 15_000) from--;
  const hidden = new Set(archived.slice(0, from));
  return list.filter(row => !hidden.has(row));
}
