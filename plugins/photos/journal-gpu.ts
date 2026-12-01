import type { Asset } from './contract.ts';
import { thumbnailEdge } from './journal-atlas.ts';
import type { ThumbnailEdge } from './journal-atlas.ts';
import { denseThumbnail, gridThumbnail, photoIdentity } from './journal-images.ts';
import type { PhotoRef, ThumbnailQueue, ThumbnailRequest } from './journal-images.ts';
import { beginGridZoom, finishGridZoom, gridScrollTrack, hitGridTile, restLayer, springLayers, visibleTiles,
  zoomLayers, ZOOM_SETTLE_MS } from './journal-gpu-model.ts';
import type { GridLayer, GridZoom, GridZoomTarget } from './journal-gpu-model.ts';
import { anchorGrid, clamp, gridAnchor, gridGeometry, gridLevel } from './journal-model.ts';
import type { Point } from './journal-model.ts';
import { createThumbnailWorker } from './journal-thumbnail-worker.ts';
import type { DecodedThumbnail, ThumbnailDecode, ThumbnailReply } from './journal-thumbnail-worker.ts';
import { gridContext, JournalWebGL } from './journal-webgl.ts';
import type { GridContext } from './journal-webgl.ts';

type GpuPhoto = { thumb: ThumbnailRequest | null; dense: ThumbnailRequest | null; sharp: ThumbnailRequest | null; identity: string };
export function gpuPhoto(photo: PhotoRef, pixels: number): GpuPhoto {
  const thumb = gridThumbnail(photo, 0);
  return {
    thumb, dense: thumb && denseThumbnail(thumb), sharp: gridThumbnail(photo, pixels),
    identity: photoIdentity(photo),
  };
}
export function textureRequest(photo: GpuPhoto, edge: ThumbnailEdge) {
  return edge === 64 ? photo.dense : edge === 512 ? photo.sharp : photo.thumb;
}

export type GpuDemand = { first: number; end: number; edge: ThumbnailEdge };
export type GpuView = {
  width: number; height: number; count: number; available: number;
  level: number; leading: number; trackScale: number;
  selecting: boolean; selection: Map<string, number>; images?: ThumbnailQueue;
  asset(at: number): Asset | undefined;
  photo(asset: Asset): GpuPhoto;
  onCommit(target: GridZoomTarget): void;
  onDemand(demand: GpuDemand | null): void;
  onReady(renderer: GridContext['name'] | null): void;
  onResolution(ratio: number): void;
};
type Gesture = { zoom: GridZoom; point: Point; size: number; reduced: boolean; spring?: { start: number; target: GridZoomTarget } };
type ActiveDecode = { key: string; colorKey: string; url: string; edge: ThumbnailEdge; images: ThumbnailQueue };
type Upload = ActiveDecode & DecodedThumbnail;

const placeholders = [0x74848b, 0x8d8175, 0x737f75, 0x82808a, 0x818b8d, 0x938680, 0x7e8070];
// Keep a stable drawing buffer through gestures. Resizing the backing store
// at their edges can stall the main thread while the compositor releases it.
const rasterRatio = (width: number, height: number) =>
  Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(1_300_000 / (width * height)));
const decodeLimit = 2;
const averageColorLimit = 8192;

class TileMarks {
  private readonly pool: { root: HTMLSpanElement; duration: HTMLSpanElement; badge: HTMLSpanElement }[] = [];
  private used = 0;
  private previous = 0;
  constructor(private readonly layer: HTMLDivElement) {}

  begin() { this.used = 0; }

  add(x: number, y: number, size: number, video: boolean, seconds: number, order: number) {
    const slot = this.used++;
    if (!this.pool[slot]) {
      const root = document.createElement('span');
      root.className = 'pa-journal__gpu-mark';
      const duration = document.createElement('span');
      duration.className = 'pa-journal__duration';
      const badge = document.createElement('span');
      badge.className = 'pa-journal__badge';
      root.append(duration, badge);
      this.layer.append(root);
      this.pool[slot] = { root, duration, badge };
    }
    const { root, duration, badge } = this.pool[slot];
    root.hidden = false;
    root.classList.toggle('is-compact', size < 34);
    root.style.transform = `translate(${x}px,${y}px) scale(${size / 100})`;
    root.style.setProperty('--tile', `${size}px`);
    root.style.setProperty('--tile-scale', String(size / 100));
    duration.hidden = !video;
    badge.hidden = !order;
    if (video) {
      const label = seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '';
      if (duration.textContent !== label) duration.textContent = label;
    }
    if (order && badge.textContent !== String(order)) badge.textContent = String(order);
  }

  end() {
    for (let index = this.used; index < this.previous; index++) this.pool[index].root.hidden = true;
    this.previous = this.used;
  }

  dispose() { this.layer.replaceChildren(); }
}

export class JournalGpu {
  private context: GridContext | null = null;
  private renderer: JournalWebGL | undefined;
  private worker: Worker | undefined;
  private workerReady = false;
  private active = false;
  private frame = 0;
  private config: GpuView | undefined;
  private unsubscribe: (() => void) | undefined;
  private gesture: Gesture | undefined;
  private readonly marks: TileMarks;
  private readonly colors = new Map<string, number>();
  private readonly jobs = new Map<number, ActiveDecode>();
  private readonly decoding = new Set<string>();
  private readonly uploads: Upload[] = [];
  private nextId = 0;
  private paintedTop = 0;
  private lastDemand = '';
  private demand: GpuDemand | null = null;
  private demandTimer: ReturnType<typeof setTimeout> | undefined;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private dpr: MediaQueryList | undefined;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly scroller: HTMLDivElement, marks: HTMLDivElement) {
    this.marks = new TileMarks(marks);
    canvas.addEventListener('webglcontextlost', this.lost);
    canvas.addEventListener('webglcontextrestored', this.restored);
    this.watchResolution();
  }

  configure(config: GpuView) {
    const previous = this.config;
    this.config = config;
    if (previous?.images !== config.images) {
      this.unsubscribe?.();
      this.unsubscribe = config.images?.subscribeReady(this.invalidate);
    }
    if (previous && (previous.width !== config.width || previous.height !== config.height)) {
      this.clearGesture();
      if (this.active && previous.width !== config.width && previous.width && previous.height &&
        config.width && config.height && config.count) {
        const geometry = gridGeometry(config.width, config.level);
        const anchor = gridAnchor(gridGeometry(previous.width, previous.level), previous.leading, this.paintedTop,
          { x: previous.width / 2, y: previous.height / 2 }, previous.count);
        const target = anchorGrid(geometry, anchor, { x: config.width / 2, y: config.height / 2 }, config.count, config.height);
        this.commit({ ...target, level: config.level, geometry });
      }
    } else if (this.gesture && previous?.count !== config.count) this.clearGesture();
    this.invalidate();
  }

  start() {
    this.context = gridContext(this.canvas);
    if (!this.context) { this.config?.onReady(null); return; }
    if (!this.makeRenderer()) return;
    try {
      this.worker = createThumbnailWorker();
      this.worker.onmessage = this.decoded;
      this.worker.onerror = this.unavailable;
      this.worker.onmessageerror = this.unavailable;
      this.startupTimer = setTimeout(this.unavailable, 3000);
    } catch { this.unavailable(); }
  }

  get zooming() { return !!this.gesture; }

  get top() { return this.scroller.scrollTop * (this.config?.trackScale ?? 1); }

  begin(point: Point) {
    const config = this.config;
    if (!this.active || !config?.width || !config.height || !config.count) return false;
    if (this.gesture?.spring) this.commit(this.gesture.spring.target);
    if (this.gesture) return false;
    const { width, height, count, level, leading } = this.config!;
    const zoom = beginGridZoom(width, height, count, level, leading, this.top, point);
    this.gesture = { zoom, point, size: zoom.sizes[level], reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
    this.scroller.toggleAttribute('data-grid-zooming', true);
    return true;
  }

  move(point: Point, ratio: number) {
    const gesture = this.gesture;
    if (!gesture || gesture.spring) return;
    gesture.point = point;
    gesture.size = clamp(ratio, .01, 100) * gesture.zoom.sizes[gesture.zoom.level];
    if (!gesture.reduced) this.invalidate();
  }

  end(cancelled: boolean) {
    const gesture = this.gesture;
    const config = this.config;
    if (!gesture || !config || gesture.spring) return;
    const target = finishGridZoom(gesture.zoom, gesture.point, gesture.size, config.count, config.height, cancelled);
    if (gesture.reduced) this.commit(target);
    else {
      gesture.spring = { start: performance.now(), target };
      this.invalidate();
    }
  }

  step(steps: number, point: Point) {
    if (this.gesture?.spring) this.commit(this.gesture.spring.target);
    const level = this.config?.level;
    if (level === undefined) return;
    const next = gridLevel(level + steps);
    if (next === level || !this.begin(point)) return;
    const gesture = this.gesture!;
    const { count, height } = this.config!;
    const target = finishGridZoom(gesture.zoom, point, gesture.zoom.sizes[next], count, height, false);
    if (gesture.reduced) this.commit(target);
    else {
      gesture.spring = { start: performance.now(), target };
      this.invalidate();
    }
  }

  interrupt() {
    this.clearGesture();
    this.invalidate();
  }

  hit(point: Point) {
    const config = this.config;
    if (!config || !this.active) return null;
    if (this.gesture?.spring) {
      const layers = springLayers(this.gesture.zoom, this.gesture.point, this.gesture.size, this.gesture.spring.target,
        performance.now() - this.gesture.spring.start);
      const layer = layers.reduce((best, candidate) => candidate.opacity > best.opacity ? candidate : best);
      const at = hitGridTile(layer, point, config.available);
      this.commit(this.gesture.spring.target);
      return at;
    }
    if (this.gesture) return null;
    return hitGridTile(this.rest(config), point, config.available);
  }

  invalidate = () => {
    if (this.active && !this.frame) this.frame = requestAnimationFrame(this.paint);
  };

  private rest(config: GpuView) {
    return restLayer({ geometry: gridGeometry(config.width, config.level), leading: config.leading }, this.top);
  }

  private commit(target: GridZoomTarget) {
    const config = this.config!;
    this.clearGesture();
    const { scale } = gridScrollTrack(config.count, target.geometry, target.leading, config.height);
    this.config = { ...config, level: target.level, leading: target.leading, trackScale: scale };
    config.onCommit(target);
    this.invalidate();
  }

  private clearGesture() {
    if (!this.gesture) return;
    this.gesture = undefined;
    this.scroller.removeAttribute('data-grid-zooming');
    this.lastDemand = '';
    this.demand = null;
    clearTimeout(this.demandTimer);
    this.demandTimer = undefined;
    this.config?.onDemand(null);
  }

  private watchResolution = () => {
    this.dpr?.removeEventListener('change', this.watchResolution);
    this.dpr = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    this.dpr.addEventListener('change', this.watchResolution, { once: true });
    this.config?.onResolution(window.devicePixelRatio || 1);
    this.invalidate();
  };

  private makeRenderer() {
    try {
      this.renderer = new JournalWebGL(this.canvas, this.context!);
      return true;
    } catch {
      this.unavailable();
      return false;
    }
  }

  private setActive(active: boolean) {
    this.active = active;
    this.config?.onReady(active ? this.context!.name : null);
    if (active) this.invalidate();
    else {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.clearGesture();
      this.marks.begin(); this.marks.end();
    }
  }

  private lost = (event: Event) => {
    event.preventDefault();
    this.setActive(false);
    // A lost context has already torn down its GL objects.
    this.renderer = undefined;
    this.uploads.length = 0;
    this.decoding.clear();
    this.jobs.clear();
  };

  private restored = () => {
    if (!this.worker) return;
    // WebGL1 extensions must be acquired again after restoration.
    this.context = gridContext(this.canvas);
    if (!this.context) { this.unavailable(); return; }
    if (this.makeRenderer()) this.setActive(this.workerReady);
  };

  private unavailable = () => {
    this.setActive(false);
    this.renderer?.dispose();
    this.renderer = undefined;
    this.stopWorker();
  };

  private stopWorker() {
    clearTimeout(this.startupTimer);
    this.worker?.terminate();
    this.worker = undefined;
    this.uploads.length = 0;
    this.jobs.clear();
    this.decoding.clear();
  }

  dispose() {
    this.config = undefined;
    this.setActive(false);
    this.stopWorker();
    this.unsubscribe?.();
    this.dpr?.removeEventListener('change', this.watchResolution);
    this.canvas.removeEventListener('webglcontextlost', this.lost);
    this.canvas.removeEventListener('webglcontextrestored', this.restored);
    this.renderer?.dispose();
    this.marks.dispose();
  }

  private decoded = ({ data }: MessageEvent<ThumbnailReply>) => {
    if ('ready' in data) {
      clearTimeout(this.startupTimer);
      if (!data.ready) { this.unavailable(); return; }
      this.workerReady = true;
      if (this.renderer) this.setActive(true);
      return;
    }
    const job = this.jobs.get(data.id);
    this.jobs.delete(data.id);
    if ('error' in data) {
      if (job) {
        this.decoding.delete(job.key);
        job.images.imageFailed(job.key, job.url);
      }
    } else if (job && this.renderer) this.uploads.push({ ...job, ...data });
    this.invalidate();
  };

  private ensure(request: ThumbnailRequest | null, colorKey: string, edge: ThumbnailEdge, images?: ThumbnailQueue) {
    if (!request || !images || !this.worker || this.jobs.size + this.uploads.length >= decodeLimit ||
      this.decoding.has(request.key)) return;
    const source = images.get(request.key);
    if (!source) return;
    const id = ++this.nextId;
    this.jobs.set(id, { key: request.key, colorKey, url: source.url, edge, images });
    this.decoding.add(request.key);
    this.worker.postMessage({ id, blob: source.blob, edge, persist: edge === 64 && !source.cached } satisfies ThumbnailDecode);
  }

  private upload(renderer: JournalWebGL) {
    // The decode queue is bounded too, including after a rapid fling. Stop
    // submitting uploads once the frame has spent its small upload allowance.
    const started = performance.now();
    for (let count = 0; count < 3; count++) {
      const image = this.uploads.shift();
      if (!image) break;
      this.decoding.delete(image.key);
      renderer.upload(image.key, image.edge, image.pixels);
      this.colors.delete(image.colorKey);
      this.colors.set(image.colorKey, image.color);
      if (this.colors.size > averageColorLimit) this.colors.delete(this.colors.keys().next().value!);
      image.images.imageLoaded(image.key, image.url, image.small);
      if (performance.now() - started > 3) break;
    }
    this.invalidate();
  }

  private updateDemand(first: number, end: number, edge: ThumbnailEdge) {
    first = Math.max(0, Math.floor(first / 25) * 25);
    end = Math.min(this.config!.available, Math.ceil(end / 25) * 25);
    const key = `${first}:${end}:${edge}`;
    if (key === this.lastDemand || end <= first) return;
    this.lastDemand = key;
    this.demand = { first, end, edge };
    this.demandTimer ??= setTimeout(() => {
      this.demandTimer = undefined;
      this.config?.onDemand(this.demand);
    }, 90);
  }

  private paint = (time: number) => {
    this.frame = 0;
    const renderer = this.renderer;
    let config = this.config;
    if (!renderer || !config?.width || !config.height) return;
    let gesture = this.gesture;
    const spring = gesture?.spring;
    if (spring && time - spring.start >= ZOOM_SETTLE_MS) {
      this.commit(spring.target);
      config = this.config!;
      gesture = undefined;
    }
    const layers = !gesture || gesture.reduced ? [this.rest(config)] : spring
      ? springLayers(gesture.zoom, gesture.point, gesture.size, spring.target, time - spring.start)
      : zoomLayers(gesture.zoom, gesture.point, gesture.size);
    layers.sort((a, b) => b.opacity - a.opacity);
    const primary = layers[0];
    const { width, height, count, available, selecting, selection, images } = config;
    const ratio = rasterRatio(width, height);
    const edge = thumbnailEdge(primary.tile, ratio, (!gesture || gesture.reduced) && config.level === 0);
    this.paintedTop = this.top;
    let first = count, end = 0;

    try {
      renderer.begin(width, height, ratio);
      this.marks.begin();
      for (const layer of layers) {
        if (layer.opacity <= .002) continue;
        const { columns, leading, x, y, stride, tile, opacity } = layer;
        const { firstRow, lastRow, firstCol, lastCol } = visibleTiles(layer, width, height, count);
        if (firstRow >= lastRow || firstCol >= lastCol) continue;
        first = Math.min(first, firstRow * columns + firstCol - leading);
        end = Math.max(end, (lastRow - 1) * columns + lastCol - leading);
        for (let row = firstRow; row < lastRow; row++) {
          const top = row * stride + y;
          for (let col = firstCol; col < lastCol; col++) {
            const at = row * columns + col - leading;
            if (at < 0 || at >= count) continue;
            const left = col * stride + x;
            const asset = at < available ? config.asset(at) : undefined;
            const photo = asset && config.photo(asset);
            const order = selecting && photo ? selection.get(photo.identity) ?? 0 : 0;
            const inset = order ? tile * .025 : 0;
            const video = asset?.kind === 'video';
            const shade = video && selecting ? .57 : 1;
            const request = photo && textureRequest(photo, edge);
            let texture = request ? renderer.tile(request.key, edge) : undefined;
            if (photo && !texture) {
              if (layer === primary || opacity >= .25) this.ensure(request ?? null, photo.identity, edge, images);
              texture = (edge !== 256 && photo.thumb && renderer.tile(photo.thumb.key, 256))
                || (edge !== 64 && photo.dense && renderer.tile(photo.dense.key, 64))
                || (edge !== 512 && photo.sharp && renderer.tile(photo.sharp.key, 512)) || undefined;
            }
            const color = texture ? 0xffffff : (photo && this.colors.get(photo.identity)) ?? placeholders[at % placeholders.length];
            renderer.quad(left + inset, top + inset, tile - 2 * inset, opacity, color, shade, texture);
            if (layer === primary && (video || order)) this.marks.add(left, top, tile, video, Math.floor(asset?.duration ?? 0), order);
          }
        }
      }
      this.marks.end();
      renderer.draw();
      if (this.uploads.length) this.upload(renderer);
      if (gesture && !gesture.reduced) this.updateDemand(first, end, edge);
      if (gesture?.spring) this.invalidate();
    } catch {
      if (!this.context?.gl.isContextLost()) this.unavailable();
    }
  };
}

export function settledThumbnailEdge(width: number, height: number, level: number) {
  return thumbnailEdge(gridGeometry(width, level).tile, rasterRatio(width, height), level === 0);
}
