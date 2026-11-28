import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, startTransition } from 'react';
import type { CSSProperties } from 'react';
import type { Asset, PhotoIndex, PhotoMonth, PhotoScope } from './contract.ts';
import { gridThumbnail, JournalError, thumbnailQueue, unwrap } from './journal-images.ts';
import type { PhotoRef, Rpc, ThumbnailQueue, ThumbnailRequest } from './journal-images.ts';
import { anchorGrid, gridAnchor, gridGeometry, gridLevel, gridWindow, isGathering, monthAt, monthJump,
  nextPhotoIndex, PAGE_SIZE, pageOffsets, savedGridLevel, saveGridLevel, tileAction } from './journal-model.ts';
import type { Point } from './journal-model.ts';
import { useGridGestures } from './journal-grid-gestures.ts';
import { JournalViewer } from './journal-viewer.tsx';

export type Selection = PhotoRef & { preview?: Blob };
export const photoIdentity = (photo: PhotoRef) => JSON.stringify([photo.library, photo.asset.id]);

function focusTile(scroller: HTMLDivElement, index: number) {
  const button = scroller.querySelector<HTMLButtonElement>(`[data-photo-index="${index}"]`);
  button?.focus({ preventScroll: true });
  return !!button;
}

function tileIndex(target: EventTarget | null) {
  return target instanceof Element ? Number(target.closest<HTMLElement>('[data-photo-index]')?.dataset.photoIndex) : NaN;
}
const pageError = 'This part of your library couldn’t be opened.';

type Page = { assets: Asset[]; expected: number; error?: string };

class PhotoPages {
  private readonly pages = new Map<number, Page>();
  private readonly loading = new Set<number>();
  private offsets: number[] = [];
  private available: number | null = null;
  private snapshot = "";
  private disposed = false;
  total: number | null = null;
  version = 0;

  constructor(private readonly rpc: Rpc, private readonly scope: PhotoScope, private readonly publish: () => void) {}

  at(index: number) {
    return this.pages.get(Math.floor(index / PAGE_SIZE) * PAGE_SIZE)?.assets[index % PAGE_SIZE];
  }

  issue(offsets: number[]) {
    return offsets.map(offset => this.pages.get(offset)?.error).find(Boolean);
  }

  setTargets(offsets: number[], available: number | null, snapshot: string) {
    this.offsets = offsets;
    this.available = available;
    if (this.snapshot !== snapshot) {
      this.snapshot = snapshot;
      // The finished index can reorder records that arrived during the scan.
      // Keep painting the old pages while the viewport is checked again.
      for (const page of this.pages.values()) { page.expected = 0; page.error = undefined; }
    }
    const spare = [...this.pages.keys()].filter(offset => !offsets.includes(offset));
    for (const offset of spare.slice(0, Math.max(0, spare.length - 12))) this.pages.delete(offset);
    this.fillSlots();
  }

  retry() {
    for (const [offset, page] of this.pages) if (page.error) this.pages.delete(offset);
    this.changed();
    this.fillSlots();
  }

  dispose() { this.disposed = true; }

  private changed() { this.version++; this.publish(); }

  private fillSlots() {
    if (this.disposed) return;
    for (const offset of this.offsets) {
      if (this.loading.size >= 2) break;
      const expected = Math.min(PAGE_SIZE, (this.available ?? Infinity) - offset);
      const page = this.pages.get(offset);
      if (expected <= 0 || this.loading.has(offset) || page?.error || (page && page.expected >= expected)) continue;
      this.loading.add(offset);
      void this.read(offset, expected, this.snapshot);
    }
  }

  private async read(offset: number, expected: number, snapshot: string) {
    try {
      const result = unwrap(await this.rpc.call('photoAssets', { ...this.scope, limit: PAGE_SIZE, offset }));
      if (this.disposed || snapshot !== this.snapshot || !this.offsets.includes(offset)) return;
      this.total = result.total;
      this.pages.set(offset, { expected, assets: result.assets });
    } catch (error) {
      if (!this.disposed && snapshot === this.snapshot && this.offsets.includes(offset)) {
        this.pages.set(offset, { expected, assets: this.pages.get(offset)?.assets ?? [],
          error: error instanceof JournalError ? error.message : pageError });
      }
    } finally {
      this.loading.delete(offset);
      if (!this.disposed) {
        if (snapshot === this.snapshot && this.offsets.includes(offset)) this.changed();
        this.fillSlots();
      }
    }
  }
}

const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long', timeZone: 'UTC' });
const dayNumber = new Intl.NumberFormat();
const monthFormatter = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const labels = new WeakMap<Asset, string>();
const captureFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' });
export function photoLabel(photo: PhotoRef) {
  const cached = labels.get(photo.asset);
  if (cached) return cached;
  const { created, filename, kind } = photo.asset;
  const time = created ? Date.parse(created) : NaN;
  const label = kind === 'video' ? 'Video' : 'Photo';
  const result = Number.isFinite(time) ? `${label} from ${captureFormatter.format(time)}` : filename || label;
  labels.set(photo.asset, result);
  return result;
}

function monthName(month: string) {
  return monthFormatter.format(new Date(`${month}-01T00:00:00Z`));
}

function Timeline({ months, active, onJump }: { months: PhotoMonth[]; active: number; onJump(index: number): void }) {
  if (months.length < 2) return null;
  return <aside className="pa-journal__timeline" aria-label="Photo timeline">
    <span aria-hidden="true">{months[0].month.slice(0, 4)}</span>
    <input type="range" min="0" max={months.length - 1} value={active} aria-label="Scrub by month"
      aria-valuetext={monthName(months[active].month)} onChange={event => onJump(event.currentTarget.valueAsNumber)} />
    <span aria-hidden="true">{months.at(-1)!.month.slice(0, 4)}</span>
  </aside>;
}

function MonthPicker({ months, active, onJump }: { months: PhotoMonth[]; active: number; onJump(index: number): void }) {
  const options = useMemo(() => {
    const years = new Map<string, [PhotoMonth, number][]>();
    months.forEach((month, index) => {
      const year = month.month.slice(0, 4);
      const group = years.get(year);
      if (group) group.push([month, index]);
      else years.set(year, [[month, index]]);
    });
    return [...years].map(([year, group]) => <optgroup key={year} label={year}>
      {group.map(([month, index]) => <option key={month.month} value={index}>{monthName(month.month)}</option>)}
    </optgroup>);
  }, [months]);
  if (months.length < 2) return null;
  return <label className="pa-journal__month-picker">
    <span aria-hidden="true">Jump to month</span>
    <select aria-label="Jump to month" value={active} onChange={event => onJump(Number(event.currentTarget.value))}>
      {options}
    </select>
  </label>;
}

export function JournalGrid({ rpc, library, album, index, selecting, selection, onToggle }: {
  rpc: Rpc; library: string; album: string | null; index: PhotoIndex;
  selecting: boolean; selection: Map<string, number>; onToggle(photo: Selection): void;
}) {
  const scope = useMemo<PhotoScope>(() => ({ library, album, order: 'newest' }), [library, album]);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const settleZoom = useRef<{ x: number; y: number; point: Point; scale: number; top: number }>(null);
  const [zoom, setZoom] = useState(() => ({ level: savedGridLevel(), leading: 0 }));
  const [viewing, setViewing] = useState<{ index: number; opener: number; top: number; photo: PhotoRef; thumb?: Blob } | null>(null);
  const [viewTarget, setViewTarget] = useState<number | null>(null);
  const [navigationFailed, setNavigationFailed] = useState(false);
  const frame = useRef(0);
  const lastTop = useRef(0);
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const repaint = useRef(0);
  const focusRequest = useRef<number | null>(null);
  const restoreTop = useRef<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const [measure, setMeasure] = useState({ width: 0, height: 0, ratio: 1 });
  const [position, setPosition] = useState({ top: 0, backwards: false, idle: true });
  const [jump, setJump] = useState<{ offset: number; row: number } | null>(null);
  const [months, setMonths] = useState<PhotoMonth[]>([]);
  const [monthFailed, setMonthFailed] = useState(false);
  const [monthRetry, setMonthRetry] = useState(0);
  const [data, setData] = useState<{ pages: PhotoPages; images: ThumbnailQueue }>();
  const [revision, setRevision] = useState(0);
  const geometry = gridGeometry(measure.width, zoom.level);
  const { columns, tile, stride, gap } = geometry;
  const leading = zoom.leading % columns;
  const atRow = (row: number) => Math.max(0, row * columns - leading);
  const rowOf = (index: number) => Math.floor((index + leading) / columns);

  useEffect(() => {
    const publish = () => {
      if (repaint.current) return;
      repaint.current = requestAnimationFrame(() => {
        repaint.current = 0;
        startTransition(() => setRevision(value => value + 1));
      });
    };
    const pages = new PhotoPages(rpc, scope, publish);
    const images = thumbnailQueue(rpc, publish);
    setData({ pages, images });
    return () => {
      pages.dispose(); images.dispose();
      cancelAnimationFrame(repaint.current); repaint.current = 0;
    };
  }, [rpc, scope]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const update = () => setMeasure({ width: element.clientWidth, height: element.clientHeight, ratio: devicePixelRatio || 1 });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener('resize', update);
    return () => { observer.disconnect(); window.removeEventListener('resize', update); };
  }, []);

  useEffect(() => () => { cancelAnimationFrame(frame.current); clearTimeout(idleTimer.current); }, []);

  const gathering = isGathering(index);
  const available = album ? data?.pages.total ?? null : index.indexed;
  const total = album ? data?.pages.total ?? null : index.total ?? Math.max(data?.pages.total ?? 0, index.indexed);
  const showCount = Math.min(total ?? columns * 4, available ?? Infinity);
  const rendered = gridWindow((total ?? columns * 4) + leading, columns, stride, position.top, measure.height,
    zoom.level >= 3 ? 1 : 2);
  const firstIndex = atRow(rendered.first);
  const visibleEnd = Math.min(atRow(rendered.end), showCount);
  const adjacent = viewing ? pageOffsets(viewing.index - 1, viewing.index + 2, showCount) : [];
  const targetPage = viewTarget === null ? [] : pageOffsets(viewTarget, viewTarget + 1, showCount);
  const snapshot = album ? 'album' : index.updatedAt ?? (index.state === 'ready' ? 'ready' : 'gathering');
  const monthGeneration = gathering ? Math.ceil(index.indexed / 500) : -1;

  useEffect(() => {
    if (monthGeneration === 0 && !scope.album) return;
    let active = true;
    void rpc.call('photoMonths', scope).then(reply => {
      if (!active) return;
      if (!reply.ok) { setMonthFailed(true); return; }
      setMonths([...reply.months].filter(month => month.count > 0).sort((a, b) => a.offset - b.offset));
      setMonthFailed(false);
    }).catch(() => { if (active) setMonthFailed(true); });
    return () => { active = false; };
  }, [rpc, scope, monthGeneration, monthRetry, index.updatedAt]);

  const visiblePages = pageOffsets(firstIndex, visibleEnd, showCount, position.backwards);
  // The index count can be unknown for an album. Open its first page to size the grid.
  const offsets = [...new Set([
    ...targetPage, ...adjacent, ...(total === null ? [0] : []), ...visiblePages,
    ...pageOffsets(atRow(rendered.start), atRow(rendered.stop), showCount, position.backwards),
    ...(focus === null ? [] : pageOffsets(focus, focus + 1, showCount)),
    ...(position.idle ? pageOffsets(atRow(position.backwards ? rendered.behind : rendered.end),
      atRow(position.backwards ? rendered.first : rendered.ahead), showCount, position.backwards) : []),
  ])].join(',');
  useEffect(() => {
    data?.pages.setTargets(offsets ? offsets.split(',').map(Number) : [], available, snapshot);
  }, [data, offsets, available, snapshot]);

  const photoAt = (at: number): PhotoRef | null => {
    const asset = data?.pages.at(at);
    return asset ? { library, asset } : null;
  };
  const pixels = Math.ceil(tile * measure.ratio);
  const pageVersion = data?.pages.version;
  const preferThumb = zoom.level >= 3;
  const requests = useMemo(() => new WeakMap<Asset, ThumbnailRequest | null>(), [library, preferThumb, pixels]);
  function requestFor(photo: PhotoRef) {
    if (!requests.has(photo.asset)) requests.set(photo.asset, gridThumbnail(photo, pixels, preferThumb));
    return requests.get(photo.asset);
  }
  function thumbnailBlob(photo: PhotoRef) {
    const request = gridThumbnail(photo, pixels, true);
    return request?.version === 'thumb' ? data?.images.get(request.key)?.blob : undefined;
  }

  useEffect(() => {
    if (!data) return;
    const range = (start: number, end: number, reverse = false) => {
      const requests: ThumbnailRequest[] = [];
      for (let at = start; at < Math.min(end, showCount); at++) {
        const photo = photoAt(at);
        const request = photo && requestFor(photo);
        if (request) requests.push(request);
      }
      return reverse ? requests.reverse() : requests;
    };
    const foreground = range(firstIndex, visibleEnd, position.backwards);
    let background: ThumbnailRequest[] = [];
    if (position.idle) {
      // At high densities, prefetch at most one metadata page of thumbnails.
      const max = preferThumb ? PAGE_SIZE : Infinity;
      background = position.backwards
        ? [...range(Math.max(atRow(rendered.behind), firstIndex - max), firstIndex, true), ...range(visibleEnd, atRow(rendered.stop))]
        : [...range(visibleEnd, Math.min(atRow(rendered.ahead), visibleEnd + max)), ...range(atRow(rendered.start), firstIndex, true)];
    }
    data.images.setTargets(foreground, background);
  }, [data, pageVersion, requests, preferThumb, columns, leading, firstIndex, visibleEnd, showCount, position.backwards, position.idle,
    rendered.ahead, rendered.behind, rendered.start, rendered.stop]);

  useEffect(() => {
    if (!viewing || viewTarget === null) return;
    const photo = photoAt(viewTarget);
    const issue = data?.pages.issue(targetPage);
    if (photo) {
      setViewing({ ...viewing, index: viewTarget, photo, thumb: thumbnailBlob(photo) });
      setViewTarget(null);
    } else if (viewTarget >= showCount || issue) {
      setNavigationFailed(true);
      setViewTarget(null);
    }
  }, [viewTarget, viewing, data, pageVersion, showCount]);

  function navigateViewer(direction: -1 | 1) {
    if (!viewing) return;
    const next = nextPhotoIndex(viewing.index, direction, showCount);
    if (next === null) return;
    setNavigationFailed(false);
    const photo = photoAt(next);
    if (photo) {
      setViewTarget(null);
      setViewing({ ...viewing, index: next, photo, thumb: thumbnailBlob(photo) });
    } else {
      data?.pages.retry();
      setViewTarget(next);
    }
  }

  function closeViewer() {
    const { opener, top } = viewing!;
    focusRequest.current = opener;
    restoreTop.current = top;
    setFocus(opener);
    setViewTarget(null);
    setNavigationFailed(false);
    setViewing(null);
    // Touch dismissal can finish its native focus handling after the dialog
    // closes. Restore the opener after that pointer sequence too.
    requestAnimationFrame(() => {
      const element = scroller.current;
      if (!element || element.closest('.pa-journal')?.querySelector('dialog[open]')) return;
      element.scrollTop = top;
      focusTile(element, opener);
    });
  }

  useLayoutEffect(() => {
    if (viewing) return;
    if (restoreTop.current !== null && scroller.current) {
      scroller.current.scrollTop = restoreTop.current;
      restoreTop.current = null;
    }
    if (focusRequest.current === null) return;
    if (scroller.current && focusTile(scroller.current, focusRequest.current)) focusRequest.current = null;
  }, [revision, position.top, focus, columns, viewing]);

  function changeZoom(steps: number, from?: Point, to?: Point, previewScale?: number) {
    const element = scroller.current;
    const level = gridLevel(zoom.level + steps);
    if (!element || !measure.width || level === zoom.level) return false;
    const point = from ?? { x: measure.width / 2, y: measure.height / 2 };
    const focused = document.activeElement instanceof HTMLElement && document.activeElement.dataset.photoIndex;
    if (!from && focused) {
      const box = document.activeElement!.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      point.x = box.left + box.width / 2 - bounds.left;
      point.y = box.top + box.height / 2 - bounds.top;
    }
    const count = total ?? showCount;
    const next = gridGeometry(measure.width, level);
    const anchor = gridAnchor(geometry, leading, element.scrollTop, point, count);
    const target = to ?? point;
    const placement = count
      ? anchorGrid(next, anchor, target, count, measure.height) : { leading: 0, x: target.x, y: target.y, top: 0 };
    settleZoom.current = { ...placement, point: target,
      scale: previewScale ? previewScale * geometry.tile / next.tile : geometry.tile / next.tile };
    if (focused) focusRequest.current = Number(focused);
    setJump(null);
    setZoom({ level, leading: placement.leading });
    setPosition({ top: placement.top, backwards: false, idle: true });
    saveGridLevel(level);
    return true;
  }

  useLayoutEffect(() => {
    const next = settleZoom.current;
    if (!next) return;
    settleZoom.current = null;
    const surface = canvas.current!;
    const element = scroller.current!;
    surface.getAnimations().forEach(animation => animation.cancel());
    element.scrollTop = next.top;
    lastTop.current = element.scrollTop;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const transformOrigin = `${next.x}px ${next.y + next.top}px`;
    surface.animate([
      { transformOrigin, transform: `translate(${next.point.x - next.x}px, ${next.point.y - next.y}px) scale(${Math.max(.76, Math.min(1.27, next.scale))})` },
      { transformOrigin, transform: 'none' },
    ], { duration: 185, easing: 'cubic-bezier(.2,.65,.25,1)' });
  }, [zoom]);

  useGridGestures(scroller, canvas, changeZoom);
  const zoomKeys = useRef(changeZoom);
  zoomKeys.current = changeZoom;
  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest('dialog, textarea, [contenteditable="true"]')) return;
      const journal = scroller.current?.closest('.pa-journal');
      if (!journal || !journal.getClientRects().length || journal.querySelector('dialog[open]')
        || target !== document.body && !journal.contains(target)) return;
      const step = event.key === '-' ? 1 : event.key === '+' || event.key === '=' ? -1 : 0;
      if (step) { event.preventDefault(); zoomKeys.current(step); }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  function onScroll() {
    if (!scroller.current || frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const top = scroller.current?.scrollTop ?? lastTop.current;
      const backwards = top < lastTop.current;
      lastTop.current = top;
      // Quantize updates at row boundaries. The browser translates the rest
      // of the scroll without a React render or a synchronous layout read per tile.
      setJump(previous => previous && previous.row !== Math.floor(top / stride) ? null : previous);
      setPosition(previous => {
        const sameRows = Math.floor(previous.top / stride) === Math.floor(top / stride)
          && Math.ceil((previous.top + measure.height) / stride) === Math.ceil((top + measure.height) / stride);
        return sameRows && !previous.idle && previous.backwards === backwards ? previous : { top, backwards, idle: false };
      });
      clearTimeout(idleTimer.current);
      idleTimer.current = setTimeout(() => setPosition(previous => ({ ...previous, idle: true })), 160);
    });
  }

  function jumpToMonth(choice: number) {
    const month = months[choice];
    if (!month || !scroller.current) return;
    canvas.current?.getAnimations().forEach(animation => animation.cancel());
    scroller.current.scrollTop = monthJump({ ...month, offset: month.offset + leading }, columns, stride);
    setJump({ offset: month.offset, row: Math.floor(scroller.current.scrollTop / stride) });
  }

  function activateTile(at: number) {
    const photo = photoAt(at);
    if (!photo) return;
    const action = tileAction(selecting, photo.asset.kind === 'video');
    if (action === 'select') {
      const request = requestFor(photo);
      onToggle({ ...photo, preview: request ? data?.images.get(request.key)?.blob : undefined });
    }
    if (action === 'view' && scroller.current) {
      // Give the native dialog an opener even on browsers that don't focus
      // buttons when they are tapped.
      focusTile(scroller.current, at);
      setViewing({ index: at, opener: at, top: scroller.current.scrollTop, photo, thumb: thumbnailBlob(photo) });
    }
  }

  function onTileKey(event: React.KeyboardEvent<HTMLDivElement>, at: number) {
    const destination = { ArrowUp: at - columns, ArrowDown: at + columns, ArrowLeft: at - 1, ArrowRight: at + 1,
      Home: event.ctrlKey || event.metaKey ? 0 : atRow(rowOf(at)),
      End: event.ctrlKey || event.metaKey ? showCount - 1 : atRow(rowOf(at) + 1) - 1,
    }[event.key];
    const element = scroller.current;
    if (destination === undefined || !element) return;
    event.preventDefault();
    const next = Math.min(showCount - 1, Math.max(0, destination));
    const top = rowOf(next) * stride;
    if (top < element.scrollTop) element.scrollTop = top;
    if (top + tile > element.scrollTop + measure.height) element.scrollTop = Math.max(0, top + tile - measure.height);
    focusRequest.current = next;
    setFocus(next);
    if (focusTile(element, next)) focusRequest.current = null;
  }

  const displayedIndex = jump?.row === rendered.first ? jump.offset : firstIndex;
  const activeMonth = monthAt(months, displayedIndex);
  const activePhoto = photoAt(displayedIndex);
  const date = activePhoto?.asset.created;
  const capture = date ? Date.parse(date) : NaN;
  const dateKnown = Number.isFinite(capture);
  const month = dateKnown ? monthFormatter.format(capture)
    : !activePhoto && months[activeMonth] && displayedIndex < showCount ? monthName(months[activeMonth].month) : '';
  const day = dateKnown ? `${weekday.format(capture)} ${dayNumber.format(new Date(capture).getUTCDate())}`
    : activePhoto ? 'No capture date' : '';
  const issue = data?.pages.issue(total === null ? [0] : visiblePages);
  const rows = Array.from({ length: rendered.stop - rendered.start }, (_, i) => rendered.start + i);
  if (focus !== null && focus < showCount) {
    const row = rowOf(focus);
    if (row < rendered.start || row >= rendered.stop) rows.push(row);
  }
  rows.sort((a, b) => a - b);
  const firstTab = focus !== null && photoAt(focus) ? focus : Array.from(
    { length: Math.max(0, visibleEnd - firstIndex) }, (_, i) => firstIndex + i).find(at => photoAt(at));

  return <section className="pa-journal__browser" aria-label={album ? 'Album photos' : 'Library photos'}>
    <div className="pa-journal__date-bar">
      <div>
        {month && <h2 className="pa-journal__serif">{month}</h2>}
        {day && <span className="pa-journal__date-day">{day}</span>}
        {!month && !day && gathering && firstIndex >= showCount && <span className="pa-journal__date-day">Loading photos in this part of the library…</span>}
        {!month && !day && total === null && !issue && <span className="pa-journal__date-day" role="status">Loading album…</span>}
      </div>
      <div className="pa-journal__grid-tools">
        <MonthPicker months={months} active={activeMonth} onJump={jumpToMonth} />
        <div className="pa-journal__zoom" role="group" aria-label="Grid zoom">
          <button type="button" aria-label="Zoom out" title="Zoom out" aria-disabled={zoom.level === gridLevel(zoom.level + 1) || undefined}
            onClick={() => changeZoom(1)}>−</button>
          <button type="button" aria-label="Zoom in" title="Zoom in" aria-disabled={zoom.level === 0 || undefined}
            onClick={() => changeZoom(-1)}>+</button>
          <span className="pa-journal__sr" role="status">{columns} {columns === 1 ? 'column' : 'columns'}</span>
        </div>
      </div>
    </div>
    {issue && <div className="pa-journal__notice" role="alert">{issue}
      <button className="pa-journal__quiet" type="button" onClick={() => data?.pages.retry()}>Try again</button>
    </div>}
    {monthFailed && <div className="pa-journal__notice" role="status">Dates couldn’t be loaded.
      <button className="pa-journal__quiet" type="button" onClick={() => setMonthRetry(value => value + 1)}>Reload dates</button>
    </div>}
    {total === 0 && !gathering && !issue && <p className="pa-journal__quiet-text">{album ? 'There are no photos in this album yet.' : 'There are no photos in this library yet.'}</p>}
    <div className="pa-journal__grid-area">
      <div className="pa-journal__scroll" ref={scroller} onScroll={onScroll}
        onClick={event => {
          const at = tileIndex(event.target);
          if (Number.isInteger(at)) activateTile(at);
        }}
        onKeyDown={event => {
          const at = tileIndex(event.target);
          if (Number.isInteger(at)) onTileKey(event, at);
        }}
        onFocus={event => {
          const at = tileIndex(event.target);
          if (Number.isInteger(at)) setFocus(at);
        }}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocus(null);
        }}>
        <div className={`pa-journal__canvas${tile <= 26 ? ' is-compact' : ''}`} ref={canvas} style={{
          height: rendered.rows ? (rendered.rows - 1) * stride + tile : 0,
          '--cols': columns, '--tile': `${tile}px`, '--gap': `${gap}px`,
        } as CSSProperties}>
          {measure.width > 0 && rows.map(row => <div className="pa-journal__grid-row" key={row}
            style={{ transform: `translateY(${row * stride}px)` }}>
            {Array.from({ length: Math.min(columns, (total ?? columns * 4) + leading - row * columns) }, (_, col) => {
              const at = row * columns + col - leading;
              if (at < 0) return <span key={at} aria-hidden="true" />;
              const photo = photoAt(at);
              const request = photo && requestFor(photo);
              const thumbnail = request ? data?.images.get(request.key) : undefined;
              const order = selecting && photo ? selection.get(photoIdentity(photo)) ?? 0 : 0;
              return <GridTile key={at} at={at} photo={photo?.asset} label={photo ? photoLabel(photo) : undefined}
                images={data?.images} keyVersion={request?.key} url={thumbnail?.url}
                order={order} selecting={selecting} tab={at === firstTab} />;
            })}
          </div>)}
        </div>
      </div>
      <Timeline months={months} active={activeMonth} onJump={jumpToMonth} />
    </div>
    {viewing && <JournalViewer rpc={rpc} photo={viewing.photo} thumb={viewing.thumb}
      selected={selection.has(photoIdentity(viewing.photo))} previous={nextPhotoIndex(viewing.index, -1, showCount) !== null}
      next={nextPhotoIndex(viewing.index, 1, showCount) !== null} pending={viewTarget !== null} navigationFailed={navigationFailed}
      navigate={navigateViewer} onClose={closeViewer}
      onToggle={preview => onToggle({ ...viewing.photo, preview })} />}
  </section>;
}

const GridTile = memo(function GridTile({ at, photo, label, images, keyVersion, url, order, selecting, tab }: {
  at: number; photo?: Asset; label?: string; images?: ThumbnailQueue; keyVersion?: string; url?: string;
  order: number; selecting: boolean; tab: boolean;
}) {
  // Keep a stable button as pages and images arrive. A touch sequence can
  // otherwise lose its target while the gesture is still in progress.
  if (!photo) return <button type="button" className="pa-journal__skeleton" aria-hidden="true" tabIndex={-1} />;
  const video = photo.kind === 'video';
  const seconds = Math.floor(photo.duration ?? 0);
  return <button type="button" className={`pa-journal__tile${order ? ' is-picked' : ''}`}
    aria-pressed={selecting && !video ? order > 0 : undefined}
    aria-label={label} aria-disabled={selecting && video || undefined}
    data-photo-index={at} tabIndex={tab ? 0 : -1}>
    {keyVersion && url && <img src={url} alt="" decoding="async" draggable={false}
      onLoad={() => images?.imageLoaded(keyVersion, url)}
      onError={event => { if (event.currentTarget.isConnected) images?.imageFailed(keyVersion, url); }} />}
    {video && <span className="pa-journal__duration" aria-hidden="true">
      {seconds > 0 && `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}
    </span>}
    {order > 0 && <span className="pa-journal__badge" aria-hidden="true">{order}</span>}
  </button>;
});
