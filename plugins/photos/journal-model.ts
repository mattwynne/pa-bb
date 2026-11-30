import type { PhotoIndex, PhotoMonth } from './contract.ts';

export const PAGE_SIZE = 100;
export const TILE_GAP = 3;

export const GRID_LEVELS = [1, 3, 5, 9, 15] as const;
export const DEFAULT_GRID_LEVEL = 1;
const zoomStorageKey = 'pa-photos-journal-grid-level';
export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function gridLevel(level: number) {
  return clamp(Number.isInteger(level) ? level : DEFAULT_GRID_LEVEL, 0, GRID_LEVELS.length - 1);
}

export function savedGridLevel() {
  try {
    const value = localStorage.getItem(zoomStorageKey);
    return value === null ? DEFAULT_GRID_LEVEL : gridLevel(Number(value));
  } catch { return DEFAULT_GRID_LEVEL; }
}

export function saveGridLevel(level: number) {
  try { localStorage.setItem(zoomStorageKey, String(level)); } catch { /* optional preference */ }
}

export function gridGeometry(width: number, level = DEFAULT_GRID_LEVEL) {
  const base = width < 500 ? 3 : width < 700 ? 4 : width < 900 ? 5 : width < 1120 ? 6 : 7;
  const columns = Math.max(1, Math.min(Math.round(GRID_LEVELS[gridLevel(level)] * base / 3), Math.floor(width / 20)));
  const gap = level >= 3 ? 2 : TILE_GAP;
  const tile = Math.max(1, (width - (columns - 1) * gap) / columns);
  return { columns, tile, stride: tile + gap, gap };
}

type Geometry = ReturnType<typeof gridGeometry>;
export type Point = { x: number; y: number };

export function gridAnchor(geometry: Geometry, leading: number, top: number, point: Point, total: number) {
  const { columns, stride, tile } = geometry;
  const row = Math.floor((top + point.y) / stride);
  const col = clamp(Math.floor(point.x / stride), 0, columns - 1);
  const index = clamp(row * columns + col - leading, 0, Math.max(0, total - 1));
  const slot = index + leading;
  return {
    index,
    fractionX: clamp((point.x - (slot % columns) * stride) / tile, 0, 1),
    fractionY: clamp((top + point.y - Math.floor(slot / columns) * stride) / tile, 0, 1),
  };
}

export function anchorGrid(geometry: Geometry, anchor: ReturnType<typeof gridAnchor>, point: Point, total: number, height: number) {
  if (!total) return { leading: 0, top: 0, ...point };
  const { columns, stride, tile } = geometry;
  // Shift the row breaks so the anchored photo can occupy the nearest column.
  // Only the first row can have leading empty cells.
  const col = clamp(Math.round((point.x - anchor.fractionX * tile) / stride), 0, columns - 1);
  const leading = (col - anchor.index % columns + columns) % columns;
  const y = Math.floor((anchor.index + leading) / columns) * stride + anchor.fractionY * tile;
  const bottom = Math.max(0, (Math.ceil((total + leading) / columns) - 1) * stride + tile - height);
  const top = clamp(y - point.y, 0, bottom);
  return { leading, top, x: col * stride + anchor.fractionX * tile, y: y - top };
}

/** A scrolling window can shift many rows before its DOM layer needs a new origin. */
export function gridBand(first: number, rows: number, stride: number, height: number) {
  const screen = Math.ceil(height / stride);
  const band = Math.max(4, screen * 2);
  const start = Math.floor(first / band) * band;
  return { start, end: Math.min(rows, start + band + screen + 6) };
}

export function nextPhotoIndex(index: number, direction: -1 | 1, total: number) {
  const next = index + direction;
  return next >= 0 && next < total ? next : null;
}

export function toggleSelection<T>(items: T[], item: T, identity: (item: T) => string) {
  const id = identity(item);
  return items.some(existing => identity(existing) === id)
    ? items.filter(existing => identity(existing) !== id) : [...items, item];
}

export function tileAction(selecting: boolean, video: boolean) {
  return selecting ? video ? 'none' : 'select' : 'view';
}

export function isDismissSwipe({ x, y }: Point) {
  return y >= 76 && y > Math.abs(x) * 1.35;
}

export function gridWindow(total: number, columns: number, stride: number, top: number, height: number, overscan = 2) {
  const rows = Math.ceil(total / columns);
  const first = Math.min(rows, Math.floor(Math.max(0, top) / stride));
  const end = Math.min(rows, Math.ceil((Math.max(0, top) + height) / stride));
  const screen = Math.max(1, Math.ceil(height / stride));
  return {
    rows, first, end,
    start: Math.max(0, first - overscan),
    stop: Math.min(rows, end + overscan),
    ahead: Math.min(rows, end + 2 * screen),
    behind: Math.max(0, first - 2 * screen),
  };
}

/** Page starts in viewport order; a nearby date needs one bounded read even in a huge library. */
export function pageOffsets(start: number, end: number, total: number, backwards = false) {
  const offsets: number[] = [];
  const from = Math.max(0, start);
  const until = Math.min(end, total);
  if (from >= until) return offsets;
  for (let offset = Math.floor(from / PAGE_SIZE) * PAGE_SIZE; offset < until; offset += PAGE_SIZE) {
    offsets.push(offset);
  }
  return backwards ? offsets.reverse() : offsets;
}

export function monthAt(months: PhotoMonth[], offset: number) {
  let low = 0;
  let high = months.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (months[middle].offset <= offset) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

export function monthJump(month: PhotoMonth, columns: number, stride: number) {
  return Math.ceil(Math.floor(month.offset / columns) * stride);
}

export function indexProgress(index: PhotoIndex) {
  const count = index.indexed.toLocaleString();
  return 'Loading photos · ' + (index.total && index.total >= index.indexed
    ? `${count} of ${index.total.toLocaleString()}`
    : count);
}

export function isGathering(index: PhotoIndex) {
  return index.state === 'empty' || index.state === 'indexing';
}

export function indexNotice(index: PhotoIndex | null) {
  const error = index?.error?.replace(/\.$/, '');
  if (error === 'Reconnect Apple in iCloud settings' || error === 'Open iCloud settings to connect or reconnect Apple') return 'reconnect';
  if (index && (index.state === 'error' || error)) return index.indexed > 0 || index.updatedAt ? 'refresh-failed' : 'load-failed';
  return null;
}

type IndexReply = ({ ok: true } & PhotoIndex) | { ok: false; error: string };

/** iCloud gates refreshes and applies its own backoff. Check less often outside the initial scan. */
export async function observeIndex(
  read: () => Promise<IndexReply>, publish: (index: PhotoIndex) => void, signal: AbortSignal, retry?: EventTarget,
) {
  let index: PhotoIndex = { state: 'empty', indexed: 0, total: null, updatedAt: null, error: null };
  while (!signal.aborted) {
    const reply = await read().catch(() => ({ ok: false as const, error: 'Your library couldn’t be opened.' }));
    if (signal.aborted) return;
    if (!reply.ok) index = { ...index, state: 'error', error: reply.error };
    else {
      // Starting a retry doesn't confirm that the last check recovered.
      const retrying = reply.state === 'indexing' && !reply.error && reply.updatedAt
        && reply.updatedAt === index.updatedAt && indexNotice(index) === 'refresh-failed';
      index = retrying ? { ...reply, error: index.error ?? 'Refresh failed.' } : reply;
    }
    publish(index);
    const notice = indexNotice(index);
    if (notice === 'reconnect' || signal.aborted) return;
    await pauseIndex(signal, !notice && isGathering(index) && !index.updatedAt ? 2000 : 60_000, retry);
  }
}

function pauseIndex(signal: AbortSignal, delay: number, retry?: EventTarget) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      retry?.removeEventListener('retry', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
    retry?.addEventListener('retry', finish, { once: true });
  });
}

const zoomHysteresis = .035;

/** Compare finger distance and tile sizes in log space, so each midpoint is symmetric. */
export function pinchLevel(sizes: number[], size: number, current: number, hysteresis = zoomHysteresis) {
  const logSize = Math.log(size);
  let level = current;
  while (level > 0 && logSize > (Math.log(sizes[level - 1]) + Math.log(sizes[level])) / 2 + hysteresis) level--;
  while (level < sizes.length - 1 && logSize < (Math.log(sizes[level + 1]) + Math.log(sizes[level])) / 2 - hysteresis) level++;
  return level;
}

export function pinchSize(size: number, min: number, max: number) {
  const edge = clamp(size, min, max);
  const excess = Math.log(size / edge);
  // Within the grid's range, physical tile size follows finger distance exactly.
  return edge * Math.exp(excess / (1 + 4 * Math.abs(excess)));
}

export function zoomTransform(point: Point, anchor: Point, scale: number) {
  return `translate3d(${point.x - anchor.x * scale}px,${point.y - anchor.y * scale}px,0) scale(${scale})`;
}
