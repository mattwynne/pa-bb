import type { Asset, PhotoIndex, PhotoMonth, PhotoScope } from './contract.ts';

type Order = PhotoScope['order'];
type Source = { library: string; indexed: number; read(offset: number, limit: number): Promise<Asset[]> };

export function combinedIndex(first: PhotoIndex, second: PhotoIndex): PhotoIndex {
  const error = [first.error, second.error].find(message => message?.toLowerCase().includes('reconnect'))
    ?? first.error ?? second.error;
  const failed = first.state === 'error' || second.state === 'error';
  const ready = first.state === 'ready' && second.state === 'ready';
  return {
    state: failed ? 'error' : ready ? 'ready' : 'indexing',
    indexed: first.indexed + second.indexed,
    total: first.total === null || second.total === null ? null : first.total + second.total,
    updatedAt: first.updatedAt && second.updatedAt ? [first.updatedAt, second.updatedAt].sort()[1] : null,
    snapshot: JSON.stringify([first.updatedAt, first.indexed, second.updatedAt, second.indexed]),
    error: error ?? (failed ? 'Could not read iCloud Photos. Try again or check the Apple connection in iCloud settings.' : null),
  };
}

export function combinedMonths(sources: { months: PhotoMonth[]; indexed: number }[], order: Order) {
  const counts = new Map<string, number>();
  for (const { months } of sources) {
    for (const { month, count } of months) counts.set(month, (counts.get(month) ?? 0) + count);
  }
  const keys = [...counts.keys()].sort();
  if (order === 'newest') keys.reverse();
  // iCloud omits undated items from the month list but includes them in offsets.
  let offset = order === 'oldest' ? sources.reduce((sum, { months, indexed }) => sum + (months[0]?.offset ?? indexed), 0) : 0;
  return keys.map(month => {
    const count = counts.get(month)!;
    const row = { month, count, offset };
    offset += count;
    return row;
  });
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export async function combinedPage(sources: readonly [Source, Source], order: Order, offset: number, limit: number) {
  const [left, right] = sources;
  const total = left.indexed + right.indexed;
  if (offset >= total) return { total, assets: [] };
  const compare = (a: Asset, b: Asset) => (order === 'oldest' ? 1 : -1) *
    (compareText(a.created ?? '', b.created ?? '') || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));

  // Find how many records the skipped prefix takes from each sorted library.
  // Read adjacent records together, so a deep jump needs logarithmic reads.
  const neighbors = async (source: Source, cut: number) => {
    const start = Math.max(0, cut - 1);
    const length = Math.min(source.indexed, cut + 1) - start;
    const rows = length ? await source.read(start, length) : [];
    if (rows.length !== length) throw new Error('Photo index changed during the read');
    return { before: cut > 0 ? rows[0] : undefined, after: rows[cut - start] };
  };
  let low = Math.max(0, offset - right.indexed);
  let high = Math.min(offset, left.indexed);
  while (low < high) {
    const cut = Math.floor((low + high) / 2);
    const [a, b] = await Promise.all([neighbors(left, cut), neighbors(right, offset - cut)]);
    if (b.before && a.after && compare(a.after, b.before) <= 0) low = cut + 1;
    else high = cut;
  }

  const starts = [low, offset - low];
  const [a, b] = await Promise.all(sources.map(async (source, i) => {
    const length = Math.min(limit, source.indexed - starts[i]);
    const rows = length ? await source.read(starts[i], length) : [];
    if (rows.length !== length) throw new Error('Photo index changed during the read');
    return rows.map(asset => ({ ...asset, sourceLibrary: source.library }));
  }));
  const assets: Asset[] = [];
  let i = 0;
  let j = 0;
  while (assets.length < limit && (i < a.length || j < b.length)) {
    if (j === b.length || i < a.length && compare(a[i], b[j]) <= 0) assets.push(a[i++]);
    else assets.push(b[j++]);
  }
  return { total, assets };
}
