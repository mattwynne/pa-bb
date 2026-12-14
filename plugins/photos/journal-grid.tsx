import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, startTransition } from 'react';
import type { CSSProperties } from 'react';
import { Alert } from './components/ui/alert.js';
import { Button } from './components/ui/button.js';
import { EmptyStatePanel } from './components/ui/empty-state.js';
import type { Asset, PhotoIndex, PhotoMonth, PhotoScope } from './contract.ts';
import { denseThumbnail, gridThumbnail, JournalError, photoIdentity, thumbnailQueue, unwrap } from './journal-images.ts';
import type { PhotoRef, Rpc, ThumbnailQueue, ThumbnailRequest } from './journal-images.ts';
import { GRID_LEVELS, anchorGrid, gridAnchor, gridBand, gridGeometry, gridLevel, gridWindow, isGathering, monthAt, monthJump,
  indexNotice, nextPhotoIndex, PAGE_SIZE, pageOffsets, pinchLevel, pinchSize, savedGridLevel, saveGridLevel, zoomTransform } from './journal-model.ts';
import type { Point } from './journal-model.ts';
import type { GridGestures } from './journal-grid-gestures.ts';
import { useGridGestures } from './journal-grid-gestures.ts';
import { JournalViewer } from './journal-viewer.tsx';
import { gpuPhoto, JournalGpu, settledThumbnailEdge, textureRequest } from './journal-gpu.ts';
import type { GpuDemand } from './journal-gpu.ts';
import { gridScrollTrack } from './journal-gpu-model.ts';
import type { GridZoomTarget } from './journal-gpu-model.ts';
import type { GridContext } from './journal-webgl.ts';

export type Selection = PhotoRef & { preview?: Blob };
export { photoIdentity } from './journal-images.ts';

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
    <span aria-hidden="true"><span className="pa-journal__month-prefix">Jump to </span>month</span>
    <select aria-label="Jump to month" value={active} onChange={event => onJump(Number(event.currentTarget.value))}>
      {options}
    </select>
  </label>;
}

type ZoomLayout = { level: number; leading: number; offset: number; spacer: number | null };
type ZoomPlacement = ReturnType<typeof anchorGrid>;
type GridView = ZoomPlacement & { level: number };
type Pinch = {
  sizes: number[];
  level: number;
  nativeTop: number;
  canvasHeight: number;
  direction: number;
  anchor: ReturnType<typeof gridAnchor>;
  point: Point;
  size: number;
  rawSize: number;
  pending: GridView | null;
  held: number[];
  staged: number;
  ended: boolean;
  reduced: boolean;
};

const spring = 'linear(0, .38 18%, .77 38%, .97 60%, 1.015 79%, 1)';
const settleEasing = typeof CSS !== 'undefined' && CSS.supports('animation-timing-function', spring)
  ? spring : 'cubic-bezier(.15,.7,.25,1.04)';
const softColors = ['#74848b', '#8d8175', '#737f75', '#82808a', '#818b8d', '#938680', '#7e8070'];

export function JournalGrid({ rpc, library, album, index, selection, onToggle, savedFrom, appCount, partial, originRevision }: {
  rpc: Rpc; library: string; album: string | null; index: PhotoIndex; savedFrom?: string; appCount?: number | null; partial?: boolean; originRevision?: number;
  selection: Map<string, number>; onToggle(photo: Selection): void;
}) {
  const scope = useMemo<PhotoScope>(() => ({ library, album, order: 'newest', ...(savedFrom && { savedFrom }) }), [library, album, savedFrom]);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const gpuCanvas = useRef<HTMLCanvasElement>(null);
  const gpuMarks = useRef<HTMLDivElement>(null);
  const gpu = useRef<JournalGpu>(null);
  const [renderer, setRenderer] = useState<GridContext['name'] | 'dom' | 'pending'>('pending');
  const [gpuDemand, setGpuDemand] = useState<GpuDemand | null>(null);
  const useGpu = renderer === 'webgl2' || renderer === 'webgl';
  const [resolution, setResolution] = useState(() => window.devicePixelRatio || 1);
  const lastScrollPublish = useRef(0);
  const [accessibleRows, setAccessibleRows] = useState(3);
  const surface = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement | null>(null);
  const pinch = useRef<Pinch | null>(null);
  const committed = useRef<GridView | null>(null);
  const scrollSync = useRef<(() => void) | null>(null);
  const syncFrame = useRef(0);
  const [stage, setStage] = useState<GridView | null>(null);
  const [zoomTiles, setZoomTiles] = useState<number[] | null>(null);
  const finishTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [zoom, setZoom] = useState<ZoomLayout>(() => ({ level: savedGridLevel(), leading: 0, offset: 0, spacer: null }));
  const [previewTarget, setPreviewTarget] = useState<{ index: number; identity: string } | null>(null);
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
  const [measure, setMeasure] = useState({ width: 0, height: 0 });
  const [position, setPosition] = useState({ top: 0, backwards: false, idle: true });
  const [jump, setJump] = useState<{ offset: number; row: number } | null>(null);
  const [months, setMonths] = useState<PhotoMonth[]>([]);
  const [monthFailed, setMonthFailed] = useState(false);
  const [monthRetry, setMonthRetry] = useState(0);
  const [data, setData] = useState<{ pages: PhotoPages; images: ThumbnailQueue }>();
  const [revision, setRevision] = useState(0);
  const geometry = gridGeometry(measure.width, zoom.level);
  const { columns, tile, stride } = geometry;
  // Use a fixed layout box for the regular zoom levels so their size only
  // changes on the compositor. The single-photo layout can use full resolution.
  const tileBox = zoom.level === 0 ? tile : 100;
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
    const images = thumbnailQueue(rpc);
    setData({ pages, images });
    return () => {
      pages.dispose(); images.dispose();
      cancelAnimationFrame(repaint.current); repaint.current = 0;
    };
  }, [rpc, scope]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const update = () => {
      const { clientWidth: width, clientHeight: height } = element;
      setMeasure(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener('resize', update);
    return () => { observer.disconnect(); window.removeEventListener('resize', update); };
  }, []);

  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    clearTimeout(idleTimer.current);
    clearTimeout(finishTimer.current);
    cancelAnimationFrame(syncFrame.current);
  }, []);

  const gathering = isGathering(index);
  const available = savedFrom ? appCount ?? null : album ? data?.pages.total ?? null : index.indexed;
  const total = savedFrom ? appCount ?? null : album ? data?.pages.total ?? null : index.total ?? Math.max(data?.pages.total ?? 0, index.indexed);
  const showCount = Math.min(total ?? columns * 4, available ?? Infinity);
  const count = total ?? showCount;
  const track = gridScrollTrack(count, geometry, leading, measure.height);
  const rendered = gridWindow((total ?? columns * 4) + leading, columns, stride, position.top, measure.height,
    zoom.level >= 3 ? 1 : 2);
  const firstIndex = atRow(rendered.first);
  const visibleEnd = Math.min(atRow(rendered.end), showCount);
  const adjacent = viewing ? pageOffsets(viewing.index - 1, viewing.index + 2, showCount) : [];
  const targetPage = viewTarget === null ? [] : pageOffsets(viewTarget, viewTarget + 1, showCount);
  const snapshot = savedFrom ? JSON.stringify([index.updatedAt, originRevision, appCount])
    : album ? 'album' : index.snapshot ?? index.updatedAt ?? (index.state === 'ready' ? 'ready' : 'gathering');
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
  }, [rpc, scope, monthGeneration, monthRetry, index.updatedAt, index.snapshot, appCount, originRevision]);

  const visiblePages = pageOffsets(firstIndex, visibleEnd, showCount, position.backwards);
  const stagedGeometry = stage && gridGeometry(measure.width, stage.level);
  const stagedWindow = stagedGeometry && gridWindow(showCount + stage!.leading, stagedGeometry.columns,
    stagedGeometry.stride, stage!.top, measure.height, 1);
  const stagedStart = stagedWindow ? Math.max(0, stagedWindow.first * stagedGeometry!.columns - stage!.leading) : 0;
  const stagedEnd = stagedWindow ? Math.min(showCount, stagedWindow.end * stagedGeometry!.columns - stage!.leading) : 0;
  // The index count can be unknown for an album. Open its first page to size the grid.
  const offsets = [...new Set([
    ...targetPage, ...adjacent, ...(total === null ? [0] : []),
    ...pageOffsets(gpuDemand?.first ?? 0, gpuDemand?.end ?? 0, showCount),
    ...visiblePages, ...pageOffsets(stagedStart, stagedEnd, showCount),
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
    return asset ? { library: asset.sourceLibrary ?? library, asset } : null;
  };
  const pageVersion = data?.pages.version;
  const sharpPixels = zoom.level === 0 ? Math.ceil(tile * resolution) : 0;
  const requests = useMemo(() => new WeakMap<Asset, ThumbnailRequest | null>(), [library, sharpPixels]);
  const gpuPhotos = useMemo(() => new WeakMap<Asset, ReturnType<typeof gpuPhoto>>(), [library, sharpPixels]);
  function gpuPhotoFor(asset: Asset) {
    let photo = gpuPhotos.get(asset);
    if (!photo) {
      photo = gpuPhoto({ library: asset.sourceLibrary ?? library, asset }, sharpPixels);
      gpuPhotos.set(asset, photo);
    }
    return photo;
  }
  function requestFor(photo: PhotoRef) {
    if (!requests.has(photo.asset)) requests.set(photo.asset, gridThumbnail(photo, sharpPixels));
    return requests.get(photo.asset);
  }
  function thumbnailBlob(photo: PhotoRef) {
    const request = gridThumbnail(photo, 0, true);
    if (!request) return;
    return data?.images.get(request.key)?.blob ?? (useGpu ? data?.images.get(denseThumbnail(request).key)?.blob : undefined);
  }

  const edge = settledThumbnailEdge(measure.width, measure.height, zoom.level);
  useEffect(() => {
    if (!data) return;
    if (renderer === 'pending') return;
    const range = (start: number, end: number, reverse = false) => {
      const requests: ThumbnailRequest[] = [];
      for (let at = start; at < Math.min(end, showCount); at++) {
        const photo = photoAt(at);
        const request = photo && (useGpu ? textureRequest(gpuPhotoFor(photo.asset), gpuDemand?.edge ?? edge) : requestFor(photo));
        if (request) requests.push(request);
      }
      return reverse ? requests.reverse() : requests;
    };
    const foreground = gpuDemand ? range(gpuDemand.first, gpuDemand.end)
      : [...range(firstIndex, visibleEnd, position.backwards), ...range(stagedStart, stagedEnd)];
    let background: ThumbnailRequest[] = [];
    if (position.idle && !gpuDemand) {
      // At high densities, prefetch at most one metadata page of thumbnails.
      const max = zoom.level >= 3 ? PAGE_SIZE : Infinity;
      background = position.backwards
        ? [...range(Math.max(atRow(rendered.behind), firstIndex - max), firstIndex, true), ...range(visibleEnd, atRow(rendered.stop))]
        : [...range(visibleEnd, Math.min(atRow(rendered.ahead), visibleEnd + max)), ...range(atRow(rendered.start), firstIndex, true)];
    }
    data.images.setTargets(foreground, background);
  }, [data, pageVersion, requests, zoom.level, columns, leading, firstIndex, visibleEnd, stagedStart, stagedEnd, showCount, position.backwards, position.idle,
    rendered.ahead, rendered.behind, rendered.start, rendered.stop, renderer, edge, gpuDemand, gpuPhotos]);

  useLayoutEffect(() => {
    const driver = new JournalGpu(gpuCanvas.current!, scroller.current!, gpuMarks.current!);
    gpu.current = driver;
    return () => { driver.dispose(); gpu.current = null; };
  }, []);

  function commitGpuZoom(target: GridZoomTarget) {
    const element = scroller.current!;
    const nextTrack = gridScrollTrack(count, target.geometry, target.leading, measure.height);
    canvas.current!.style.height = `${nextTrack.height}px`;
    element.style.setProperty('--grid-scroll-scale', String(nextTrack.scale));
    element.scrollTop = target.top / nextTrack.scale;
    const top = element.scrollTop * nextTrack.scale;
    lastTop.current = top;
    lastScrollPublish.current = 0;
    clearTimeout(idleTimer.current);
    setAccessibleRows(3);
    setJump(null);
    setPosition({ top, backwards: false, idle: true });
    setZoom({ level: target.level, leading: target.leading, offset: 0, spacer: null });
    if (zoom.level !== target.level) saveGridLevel(target.level);
  }

  useLayoutEffect(() => {
    gpu.current?.configure({
      ...measure, count, available: showCount, level: zoom.level, leading, trackScale: useGpu ? track.scale : 1,
      selection, asset: at => data?.pages.at(at), images: data?.images, photo: gpuPhotoFor,
      onCommit: commitGpuZoom,
      onDemand: demand => startTransition(() => setGpuDemand(demand)),
      onReady: name => {
        const focused = tileIndex(document.activeElement);
        if (Number.isInteger(focused)) focusRequest.current = focused;
        setRenderer(name ?? 'dom');
        // Context loss and restoration share the settled layout. Convert the
        // native scroll offset if the GPU had compressed a very tall track.
        const element = scroller.current!;
        const previousScale = useGpu ? track.scale : 1;
        const nextScale = name ? track.scale : 1;
        if (previousScale !== nextScale) {
          const top = element.scrollTop * previousScale;
          canvas.current!.style.height = `${name ? track.height : canvasHeight}px`;
          element.scrollTop = top / nextScale;
        }
      },
      onResolution: setResolution,
    });
  });
  useEffect(() => { gpu.current?.start(); }, []);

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
  }, [revision, position.top, focus, columns, viewing, renderer]);

  const band = gridBand(rendered.start, rendered.rows, stride, measure.height);
  const base = band.start * stride;
  const canvasHeight = rendered.rows ? (rendered.rows - 1) * stride + tile : 0;
  const start = atRow(rendered.start);
  const end = Math.min(atRow(rendered.stop), total ?? columns * 4);
  const zoomWindow = useRef({ start, end });
  zoomWindow.current = { start, end };
  const place = (level: number, session: Pinch) => ({
    level, ...anchorGrid(gridGeometry(measure.width, level), session.anchor, session.point, count, measure.height),
  });

  function configureStage(level: number, session: Pinch) {
    if (level === session.staged || level === zoom.level) return;
    session.staged = level;
    const target = place(level, session);
    startTransition(() => {
      keepCurrentTiles();
      setStage(target);
    });
  }

  function keepCurrentTiles() {
    const { start, end } = zoomWindow.current;
    setZoomTiles(previous => previous ?? Array.from({ length: end - start }, (_, i) => start + i));
  }

  useEffect(() => {
    if (!zoomTiles) return;
    const wanted = new Set(zoomTiles);
    const missing: number[] = [];
    for (const [first, last] of [[firstIndex, visibleEnd], [stagedStart, stagedEnd], [start, end]]) {
      for (let at = first; at < last && missing.length < 24; at++) {
        if (!wanted.has(at)) { wanted.add(at); missing.push(at); }
      }
    }
    if (!missing.length) return;
    // Stage a small slice independently of input frames. A fast gesture can
    // switch layouts before staging finishes without one large React commit.
    const timeout = setTimeout(() => {
      startTransition(() => setZoomTiles(tiles => tiles && [...tiles, ...missing]));
    }, 20);
    return () => clearTimeout(timeout);
  }, [zoomTiles, firstIndex, visibleEnd, stagedStart, stagedEnd, start, end]);

  function forgetGhost() {
    ghost.current?.remove();
    ghost.current = null;
  }

  function follow(session: Pinch, layout: GridView, offset: number) {
    const element = surface.current!;
    const scale = session.size / session.sizes[layout.level];
    element.style.transform = zoomTransform(
      { x: session.point.x, y: session.point.y + layout.top - offset },
      { x: layout.x, y: layout.y + layout.top - offset }, scale,
    );
    if (ghost.current) {
      const { top, left, y, size } = ghost.current.dataset;
      ghost.current.style.transform = zoomTransform(
        { x: session.point.x, y: session.point.y - Number(top) },
        { x: Number(left), y: Number(y) - Number(top) }, session.size / Number(size),
      );
    }
  }

  function settle(session: Pinch) {
    const element = surface.current!;
    const layout = committed.current!;
    pinch.current = null;
    committed.current = null;
    const transform = element.style.transform;
    element.style.transform = '';
    if (!session.reduced && transform) {
      element.animate([{ transform }, { transform: 'none' }], { duration: 215, easing: settleEasing });
    }
    if (zoom.spacer !== null) {
      // The virtual rows already display at the right viewport coordinates.
      // Move the native scrollbar after the new layout has painted, so the
      // scrollTop setter doesn't synchronously lay out hundreds of tiles.
      canvas.current!.style.height = `${Math.max(canvasHeight, session.canvasHeight)}px`;
      const sync = () => {
        cancelAnimationFrame(syncFrame.current);
        scrollSync.current = null;
        scroller.current!.scrollTop = layout.top;
        lastTop.current = layout.top;
        element.style.top = `${base}px`;
        canvas.current!.style.height = `${canvasHeight}px`;
        if (ghost.current) ghost.current.style.top = `${Number(ghost.current.dataset.top) + layout.top}px`;
        startTransition(() => setZoom(previous => ({ ...previous, offset: 0, spacer: null })));
      };
      scrollSync.current = sync;
      syncFrame.current = requestAnimationFrame(() => { syncFrame.current = requestAnimationFrame(sync); });
    }
    const release = () => {
      if (pinch.current) return;
      element.classList.remove('is-zooming');
      startTransition(() => {
        setStage(null);
        // Keep the overlapping DOM ready for reversals, bounded even if
        // repeated pinches pan the viewport through the library.
        setZoomTiles(tiles => tiles && tiles.length > 1400
          ? tiles.filter(at => at >= start && at < end) : tiles);
      });
    };
    clearTimeout(finishTimer.current);
    finishTimer.current = setTimeout(release, 230);
    if (zoom.level !== session.level) saveGridLevel(zoom.level);
  }

  function swap(level: number, session: Pinch) {
    const target = place(level, session);
    session.pending = target;
    forgetGhost();
    if (!session.reduced) {
      // The old layer is inert and lives only for the cross-fade. Its bounded
      // anchor neighbourhood keeps the photo under the fingers in both layouts.
      const old = surface.current!;
      const frozen = old.cloneNode(false) as HTMLDivElement;
      frozen.classList.add('pa-journal__grid-ghost');
      frozen.classList.remove('is-filling');
      frozen.inert = true;
      frozen.setAttribute('aria-hidden', 'true');
      const layout = committed.current!;
      const top = base - layout.top;
      frozen.style.top = `${session.nativeTop + top}px`;
      Object.assign(frozen.dataset, { top, left: layout.x, y: layout.y, size: session.sizes[layout.level] });
      const start = Math.max(firstIndex, session.anchor.index - 24);
      const end = Math.min(visibleEnd, session.anchor.index + 25);
      for (const child of old.children) {
        const at = Number((child as HTMLElement).dataset.gridSlot);
        if (at < start) continue;
        if (at >= end) break;
        const copy = child.cloneNode(true) as HTMLElement;
        copy.removeAttribute('data-photo-index');
        frozen.append(copy);
      }
      ghost.current = frozen;
      old.before(frozen);
    }
    clearTimeout(idleTimer.current);
    startTransition(() => {
      keepCurrentTiles();
      setJump(null);
      setZoom({ level, leading: target.leading, offset: session.nativeTop - target.top,
        spacer: session.canvasHeight });
      setPosition({ top: target.top, backwards: false, idle: true });
    });
  }

  useLayoutEffect(() => {
    const session = pinch.current;
    const target = session?.pending;
    if (!session || !target || target.level !== zoom.level) return;
    session.pending = null;
    session.staged = -1;
    committed.current = target;
    if (ghost.current) {
      const frozen = ghost.current;
      frozen.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 115, fill: 'forwards' })
        .finished.then(() => { if (ghost.current === frozen) forgetGhost(); }).catch(() => {});
    }
    if (!session.reduced) follow(session, target, base);
    if (session.ended) endPinch(false);
    else movePinch(session.point, session.rawSize / session.sizes[session.level]);
  }, [zoom]);

  function beginPinch(point: Point, held: number[] = []) {
    const element = scroller.current;
    const layer = surface.current;
    if (!element || !layer || !measure.width || pinch.current) return false;
    scrollSync.current?.();
    layer.getAnimations().forEach(animation => animation.cancel());
    clearTimeout(finishTimer.current);
    forgetGhost();
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced) layer.classList.add('is-zooming');
    const sizes = GRID_LEVELS.map((_, level) => gridGeometry(measure.width, level).tile);
    const top = element.scrollTop;
    const size = sizes[zoom.level];
    pinch.current = {
      sizes, level: zoom.level, nativeTop: top, canvasHeight, direction: 0, anchor: gridAnchor(geometry, leading, top, point, count),
      point, size, rawSize: size, pending: null, held, staged: -1, ended: false,
      reduced,
    };
    committed.current = { level: zoom.level, leading, top, ...point };
    return true;
  }

  function movePinch(point: Point, ratio: number) {
    const session = pinch.current;
    const layout = committed.current;
    if (!session || !layout || session.ended) return;
    session.point = point;
    const size = ratio * session.sizes[session.level];
    if (Math.abs(Math.log(size / session.rawSize)) > .005) session.direction = Math.sign(session.rawSize - size);
    session.rawSize = size;
    session.size = pinchSize(session.rawSize, session.sizes.at(-1)!, session.sizes[0]);
    if (session.reduced) return;
    follow(session, layout, base);
    if (session.pending) return;
    const level = pinchLevel(session.sizes, session.rawSize, layout.level);
    const next = gridLevel(layout.level + session.direction);
    if (Math.abs(Math.log(ratio)) > .075) configureStage(level === layout.level ? next : level, session);
    if (level !== layout.level) swap(level, session);
  }

  function endPinch(cancelled: boolean) {
    const session = pinch.current;
    if (!session) return;
    session.ended = true;
    if (cancelled) session.rawSize = session.sizes[session.level];
    if (session.pending) return;
    const level = pinchLevel(session.sizes, session.rawSize, zoom.level);
    if (level !== zoom.level) { swap(level, session); return; }
    settle(session);
  }

  const gestures: GridGestures = useGpu ? {
    begin: point => gpu.current?.begin(point) ?? false,
    move: (point, ratio) => gpu.current?.move(point, ratio),
    end: cancelled => gpu.current?.end(cancelled),
  } : { begin: beginPinch, move: movePinch, end: endPinch };
  useGridGestures(scroller, gestures);

  function changeZoom(steps: number) {
    const level = gridLevel(zoom.level + steps);
    const element = scroller.current;
    if (!element || !useGpu && (level === zoom.level || pinch.current)) return;
    const point = { x: measure.width / 2, y: measure.height / 2 };
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.dataset.photoIndex && element.contains(focused)) {
      const box = focused.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      point.x = box.left + box.width / 2 - bounds.left;
      point.y = box.top + box.height / 2 - bounds.top;
    }
    if (useGpu) { gpu.current?.step(steps, point); return; }
    if (!beginPinch(point)) return;
    const session = pinch.current!;
    session.ended = true;
    session.rawSize = session.sizes[level];
    swap(level, session);
  }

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
    if (useGpu) {
      const driver = gpu.current;
      if (!driver || driver.zooming) return;
      const top = driver.top;
      if (Math.abs(top - lastTop.current) < 1) return;
      driver.invalidate();
      const backwards = top < lastTop.current;
      lastTop.current = top;
      // The canvas follows every native scroll frame. Page requests, dates
      // and accessibility nodes can follow at a lower rate during momentum.
      const publish = (top: number, idle: boolean) => {
        startTransition(() => {
          setJump(previous => previous?.row === Math.floor(top / stride) ? previous : null);
          setPosition({ top, backwards, idle });
          if (!idle) setAccessibleRows(3);
        });
      };
      clearTimeout(idleTimer.current);
      idleTimer.current = setTimeout(() => publish(driver.top, true), 130);
      const now = performance.now();
      if (now - lastScrollPublish.current >= 85) {
        lastScrollPublish.current = now;
        publish(top, false);
      }
      return;
    }
    if (!scroller.current || frame.current || pinch.current || scrollSync.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      if (pinch.current || scrollSync.current) return;
      const top = scroller.current?.scrollTop ?? lastTop.current;
      if (Math.abs(top - lastTop.current) < 1) return;
      setZoomTiles(null);
      setStage(null);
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
    const element = scroller.current;
    if (!month || !element) return;
    if (useGpu) {
      gpu.current?.interrupt();
      lastScrollPublish.current = 0;
    } else scrollSync.current?.();
    surface.current?.getAnimations().forEach(animation => animation.cancel());
    forgetGhost();
    setZoomTiles(null);
    setStage(null);
    const scale = useGpu ? track.scale : 1;
    element.scrollTop = monthJump({ ...month, offset: month.offset + leading }, columns, stride) / scale;
    const top = element.scrollTop * scale;
    if (useGpu) {
      clearTimeout(idleTimer.current);
      setAccessibleRows(3);
      setPosition({ top, backwards: top < lastTop.current, idle: true });
      lastTop.current = top;
      gpu.current?.invalidate();
    }
    setJump({ offset: month.offset, row: Math.floor(top / stride) });
  }

  function openViewer(at: number, photo: PhotoRef) {
    const element = scroller.current;
    if (!element) return;
    // Give the dialog a tile to restore focus to when it closes.
    focusTile(element, at);
    setViewing({ index: at, opener: at, top: element.scrollTop, photo, thumb: thumbnailBlob(photo) });
  }

  function activateTile(at: number) {
    const photo = photoAt(at);
    if (!photo) return;
    if (photo.asset.kind === 'video') {
      openViewer(at, photo);
      return;
    }
    setPreviewTarget({ index: at, identity: photoIdentity(photo) });
    const request = requestFor(photo);
    const preview = (request && data?.images.get(request.key)?.blob) || thumbnailBlob(photo);
    onToggle({ ...photo, preview });
  }

  function onTileKey(event: React.KeyboardEvent<HTMLDivElement>, at: number) {
    const destination = { ArrowUp: at - columns, ArrowDown: at + columns, ArrowLeft: at - 1, ArrowRight: at + 1,
      Home: event.ctrlKey || event.metaKey ? 0 : atRow(rowOf(at)),
      End: event.ctrlKey || event.metaKey ? showCount - 1 : atRow(rowOf(at) + 1) - 1,
    }[event.key];
    const element = scroller.current;
    if (destination === undefined || !element) return;
    event.preventDefault();
    if (useGpu) gpu.current?.interrupt();
    const next = Math.min(showCount - 1, Math.max(0, destination));
    const top = rowOf(next) * stride;
    const scale = useGpu ? track.scale : 1;
    if (top < element.scrollTop * scale) element.scrollTop = top / scale;
    if (top + tile > element.scrollTop * scale + measure.height) element.scrollTop = Math.max(0, top + tile - measure.height) / scale;
    focusRequest.current = next;
    setFocus(next);
    if (focusTile(element, next)) focusRequest.current = null;
  }

  const displayedIndex = jump?.row === rendered.first ? jump.offset : firstIndex;
  const activeMonth = monthAt(months, displayedIndex);
  const activePhoto = photoAt(displayedIndex);
  const targetIndex = previewTarget?.index ?? -1;
  const targetPhoto = targetIndex >= firstIndex && targetIndex < visibleEnd ? photoAt(targetIndex) : undefined;
  const previewIndex = targetPhoto && photoIdentity(targetPhoto) === previewTarget?.identity ? targetIndex : displayedIndex;
  const previewPhoto = previewIndex === targetIndex ? targetPhoto : activePhoto;
  const date = activePhoto?.asset.created;
  const capture = date ? Date.parse(date) : NaN;
  const dateKnown = Number.isFinite(capture);
  const month = dateKnown ? monthFormatter.format(capture)
    : !activePhoto && months[activeMonth] && displayedIndex < showCount ? monthName(months[activeMonth].month) : '';
  const day = dateKnown ? `${weekday.format(capture)} ${dayNumber.format(new Date(capture).getUTCDate())}`
    : activePhoto ? 'No capture date' : '';
  const issue = data?.pages.issue(total === null ? [0] : visiblePages);
  // A regular album has its own provider count. The library, smart All Photos
  // and Saved from depend on index coverage.
  const indexedScope = !album || album === 'smart:all';
  const empty = total === 0 && !issue && !partial && (!indexedScope || (!gathering && !indexNotice(index)));
  const held = pinch.current?.held;
  const indices = useMemo(() => {
    if (renderer !== 'dom') return [];
    const items = new Set(zoomTiles ?? Array.from({ length: end - start }, (_, i) => start + i));
    for (const at of held ?? []) if (at < showCount) items.add(at);
    if (focus !== null && focus < showCount) items.add(focus);
    return [...items].sort((a, b) => a - b);
  }, [start, end, zoomTiles, focus, showCount, held, renderer]);
  const visibleRows = Math.max(0, rendered.end - rendered.first);
  const accessStep = Math.max(1, Math.floor(60 / columns));
  useEffect(() => {
    if (!useGpu || !position.idle || accessibleRows >= visibleRows) return;
    const timer = setTimeout(() => startTransition(() => setAccessibleRows(rows => rows + accessStep)), 48);
    return () => clearTimeout(timer);
  }, [useGpu, position.idle, visibleRows, accessibleRows, accessStep]);
  const accessibleEnd = Math.min(visibleEnd, atRow(rendered.first + accessibleRows));
  const accessIndices = useMemo(() => {
    if (!useGpu) return [];
    const result = Array.from({ length: Math.max(0, accessibleEnd - firstIndex) }, (_, i) => firstIndex + i);
    if (focus !== null && focus < showCount && (focus < firstIndex || focus >= accessibleEnd)) {
      // Keep the focused row mounted while a keyboard or assistive
      // technology user moves through the virtual window.
      const first = Math.max(0, Math.floor((focus + leading) / columns) * columns - leading);
      for (let at = first; at < Math.min(showCount, first + columns); at++) {
        if (at < firstIndex || at >= accessibleEnd) result.push(at);
      }
      result.sort((a, b) => a - b);
    }
    return result;
  }, [useGpu, accessibleEnd, firstIndex, focus, showCount, columns, leading]);
  const filling = zoomTiles && indices.filter(at => at >= firstIndex && at < visibleEnd).length < visibleEnd - firstIndex;
  const firstTab = focus !== null && photoAt(focus) ? focus
    : (useGpu ? accessIndices : indices).find(at => at >= firstIndex && at < visibleEnd && photoAt(at));

  return <section className="pa-journal__browser" aria-label={album ? 'Album photos' : 'Library photos'}>
    <div className="pa-journal__date-bar">
      <div>
        {month && <h2 className="pa-journal__serif">{month}</h2>}
        {day && <span className="pa-journal__date-day">{day}</span>}
        {!month && !day && gathering && firstIndex >= showCount && <span className="pa-journal__date-day">Loading photos in this part of the library…</span>}
        {!month && !day && total === null && !issue && <span className="pa-journal__date-day" role="status">Loading album…</span>}
      </div>
      <div className="pa-journal__grid-tools">
        <button type="button" className="pa-journal__quiet pa-journal__grid-preview" disabled={!previewPhoto}
          aria-label="View photo" title={previewPhoto ? photoLabel(previewPhoto) : undefined}
          onClick={() => { if (previewPhoto) openViewer(previewIndex, previewPhoto); }}>View</button>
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
    {issue && <Alert variant="destructive" className="pa-journal__read-notice mx-3"><span>{issue}</span>
      <Button type="button" variant="ghost" onClick={() => data?.pages.retry()}>Try again</Button>
    </Alert>}
    {monthFailed && <Alert className="pa-journal__read-notice mx-3" role="status"><span>Dates couldn’t be loaded.</span>
      <Button type="button" variant="ghost" onClick={() => setMonthRetry(value => value + 1)}>Reload dates</Button>
    </Alert>}
    {empty && <EmptyStatePanel className="mx-3">
      {savedFrom ? 'No items saved from this app.' : album ? 'There are no photos in this album yet.' : 'There are no photos in this library yet.'}
    </EmptyStatePanel>}
    <div className="pa-journal__grid-area">
      <div className="pa-journal__scroll" ref={scroller} onScroll={onScroll} data-grid-renderer={renderer}
        style={{ '--grid-scroll-scale': useGpu ? track.scale : 1 } as CSSProperties}
        onClick={event => {
          const at = tileIndex(event.target);
          if (Number.isInteger(at)) activateTile(at);
          else if (useGpu && event.target === gpuCanvas.current) {
            const bounds = gpuCanvas.current.getBoundingClientRect();
            const hit = gpu.current?.hit({ x: event.clientX - bounds.left, y: event.clientY - bounds.top });
            if (hit !== null && hit !== undefined) activateTile(hit);
          }
        }}
        onKeyDown={event => {
          const at = tileIndex(event.target);
          if (Number.isInteger(at)) onTileKey(event, at);
        }}
        onFocus={event => {
          const at = tileIndex(event.target);
          if (!Number.isInteger(at)) return;
          setFocus(at);
          const photo = photoAt(at);
          if (photo) setPreviewTarget({ index: at, identity: photoIdentity(photo) });
        }}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocus(null);
        }}>
        <div className={`pa-journal__canvas${tile <= 26 ? ' is-compact' : ''}`} ref={canvas} style={{
          height: useGpu ? track.height : zoom.spacer ?? canvasHeight,
        }}>
          <div className="pa-journal__gpu-stage" aria-hidden="true" hidden={!useGpu}>
            <canvas ref={gpuCanvas} className="pa-journal__gpu-canvas" data-no-sidebar-swipe data-no-secondary-panel-swipe
              style={{ height: measure.height }} />
            <div ref={gpuMarks} className="pa-journal__gpu-marks" />
          </div>
          {useGpu && <div className="pa-journal__gpu-access" style={{
            top: base + position.top / track.scale - position.top, height: Math.max(0, (band.end - band.start) * stride),
          }}>
            {accessIndices.map(at => {
              const photo = photoAt(at);
              if (!photo) return null;
              const order = selection.get(photoIdentity(photo)) ?? 0;
              const slot = at + leading;
              return <CanvasTileButton key={photoIdentity(photo)} at={at} photo={photo.asset} label={photoLabel(photo)}
                x={slot % columns * stride} y={(Math.floor(slot / columns) - band.start) * stride} size={tile}
                order={order} tab={at === firstTab} />;
            })}
          </div>}
          {renderer === 'dom' && <div className={`pa-journal__grid-layer${zoom.level >= 3 ? ' is-dense' : ''}${pinch.current && !pinch.current.reduced ? ' is-zooming' : ''}${filling ? ' is-filling' : ''}`} ref={surface} style={{
            top: base + zoom.offset, height: Math.max(0, (band.end - band.start) * stride),
            '--tile': `${tile}px`, '--tile-box': `${tileBox}px`, '--tile-scale': tile / tileBox, '--stride': `${stride}px`,
          } as CSSProperties}>
            {measure.width > 0 && indices.map(at => {
              const photo = photoAt(at);
              const request = photo && requestFor(photo);
              const order = photo ? selection.get(photoIdentity(photo)) ?? 0 : 0;
              const slot = at + leading;
              const hidden = (at < start || at >= end) && at !== focus;
              return <GridTile key={photo ? photoIdentity(photo) : `skeleton:${at}`} at={at} photo={photo?.asset}
                label={photo ? photoLabel(photo) : undefined} hidden={hidden}
                x={hidden ? 0 : slot % columns * stride} y={hidden ? 0 : (Math.floor(slot / columns) - band.start) * stride}
                images={data?.images} keyVersion={request?.key}
                order={order} tab={at === firstTab} />;
            })}
          </div>}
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

const CanvasTileButton = memo(function CanvasTileButton({ at, photo, label, x, y, size, order, tab }: {
  at: number; photo: Asset; label: string; x: number; y: number; size: number; order: number; tab: boolean;
}) {
  const video = photo.kind === 'video';
  return <button type="button" className="pa-journal__gpu-tile" aria-label={label} data-photo-index={at}
    aria-pressed={video ? undefined : order > 0}
    tabIndex={tab ? 0 : -1} style={{ width: size, height: size, transform: `translate(${x}px,${y}px)` }} />;
});

function useTileImage(images?: ThumbnailQueue, key?: string) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (!images || !key || !ref.current) return;
    const element = ref.current;
    let active = true;
    let pending = '';
    let loaded = '';
    let cancelPaint: (() => void) | undefined;
    const paint = () => {
      const url = images.get(key)?.url;
      if (!url || url === loaded || url === pending) return;
      pending = url;
      // Decode off the visible element so a failed replacement doesn't erase
      // the last successfully painted thumbnail.
      const candidate = new Image();
      candidate.src = url;
      void candidate.decode().then(() => {
        if (!active || pending !== url) return;
        cancelPaint?.();
        cancelPaint = images.paintSoon(() => {
          if (!active || pending !== url) return;
          loaded = url;
          element.src = url;
          element.classList.add('is-decoded');
          images.imageLoaded(key, url);
        });
      }).catch(() => {
        if (active && pending === url) { pending = ''; images.imageFailed(key, url); }
      });
    };
    const unsubscribe = images.subscribe(key, paint);
    paint();
    return () => { active = false; cancelPaint?.(); unsubscribe(); };
  }, [images, key]);
  return ref;
}

const GridTile = memo(function GridTile({ at, photo, label, images, keyVersion, x, y, hidden, order, tab }: {
  at: number; photo?: Asset; label?: string; images?: ThumbnailQueue; keyVersion?: string; x: number; y: number; hidden: boolean;
  order: number; tab: boolean;
}) {
  const image = useTileImage(images, keyVersion);
  const style = { transform: `translate(${x}px,${y}px) scale(var(--tile-scale))`, '--photo-placeholder': softColors[at % softColors.length] } as CSSProperties;
  if (!photo) return <span data-grid-slot={at} className="pa-journal__skeleton" style={style} hidden={hidden}
    aria-hidden="true" />;
  const video = photo.kind === 'video';
  const seconds = Math.floor(photo.duration ?? 0);
  return <button type="button" className={`pa-journal__tile${order ? ' is-picked' : ''}`}
    aria-pressed={video ? undefined : order > 0}
    aria-label={label}
    data-grid-slot={at} data-photo-index={at} hidden={hidden} tabIndex={tab ? 0 : -1} style={style}>
    {keyVersion && <img ref={image} alt="" decoding="async" draggable={false} />}
    {video && <span className="pa-journal__duration" aria-hidden="true">
      {seconds > 0 && `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}
    </span>}
    {order > 0 && <span className="pa-journal__badge" aria-hidden="true">{order}</span>}
  </button>;
});
