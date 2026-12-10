/**
 * The records a mention search offers, best first: titles that start with the query, then titles that contain it, each in
 * the order given, at most ten. Matching ignores case and Unicode composition; an empty query offers nothing.
 */
export function rankMentions<T extends { title: string }>(records: readonly T[], query: string): T[] {
  const term = query.trim().normalize('NFC').toLowerCase();
  if (!term) return [];
  const startsWith: T[] = [], includes: T[] = [];
  for (const record of records) {
    const title = record.title.normalize('NFC').toLowerCase();
    if (title.startsWith(term)) startsWith.push(record);
    else if (title.includes(term)) includes.push(record);
  }
  return [...startsWith, ...includes].slice(0, 10);
}
