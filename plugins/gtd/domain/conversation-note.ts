type Line = { title: string; url: string; returnDate?: string };

/** A conversation as GTD writes it in a note section: one bullet of one link, a snoozed one with its date as the link title. */
export const bullet = ({ title, url, returnDate }: Line) => '- [' + title.replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, '\\$&') +
  '](<' + url.replaceAll('&', '\\&') + '>' + (returnDate ? ' "' + returnDate + '"' : '') + ')';

export const noteThreadLimit = 40;
const sectionBudget = 15_000;

/** Keep the first open links in GTD order and the newest archived links, within the note section budgets. */
export function shownInNote<T extends Line & { state: string }>(list: T[]): T[] {
  const open = list.filter(row => row.state !== 'archived');
  const archived = list.filter(row => row.state === 'archived').reverse();
  const included = new Set<T>();
  for (const group of [open, archived]) {
    const sizes = new Map<string, number>();
    const exhausted = new Set<string>();
    let count = 0;
    for (const row of group) {
      if (count === noteThreadLimit) break;
      if (exhausted.has(row.state)) continue;
      const size = (sizes.get(row.state) ?? 0) + bullet(row).length + 1;
      if (size > sectionBudget) {
        exhausted.add(row.state);
        continue;
      }
      count++;
      sizes.set(row.state, size);
      included.add(row);
    }
  }
  return list.filter(row => included.has(row));
}
