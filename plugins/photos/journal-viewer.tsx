import { useEffect, useRef, useState } from 'react';
import type { PointerEvent, RefObject } from 'react';
import { journalDialogGestures, useJournalDialog, useSwipeDismiss } from './journal-dialog.ts';
import { photoIdentity, viewerImage } from './journal-images.ts';
import type { PhotoRef, Rpc, ThumbnailVersion } from './journal-images.ts';
import { clamp, isDismissSwipe } from './journal-model.ts';
import type { Point } from './journal-model.ts';

type View = Point & { scale: number };
type ViewerImage = { url: string; blob: Blob };
type PreviewRef = RefObject<{ id: string; blob: Blob } | null>;
const fitted: View = { x: 0, y: 0, scale: 1 };
const captureDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeZone: 'UTC' });
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function useViewerImages(rpc: Rpc, photo: PhotoRef, thumb?: Blob) {
  const [images, setImages] = useState<{ thumb?: ViewerImage; full?: ViewerImage; settled?: boolean }>({});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const urls: string[] = [];
    const request = async (version: ThumbnailVersion) => {
      try {
        const blob = version === 'thumb' && thumb ? thumb : await viewerImage(rpc, photo, version, signal);
        if (!blob || signal.aborted) return;
        const url = URL.createObjectURL(blob);
        const image = new Image();
        urls.push(url);
        image.src = url;
        await image.decode();
        if (!signal.aborted) return { url, blob };
      } catch { /* try the next available size or retain the thumbnail */ }
    };
    setImages({});
    void (async () => {
      const placeholder = (thumb || photo.asset.versions.thumb) ? await request('thumb') : undefined;
      if (placeholder) setImages({ thumb: placeholder });
      if (photo.asset.kind !== 'video') {
        for (const version of ['large', 'medium'] as const) {
          if (signal.aborted) return;
          if (!photo.asset.versions[version]) continue;
          const full = await request(version);
          if (full) { setImages({ thumb: placeholder, full, settled: true }); return; }
        }
      }
      if (!signal.aborted) setImages({ thumb: placeholder, settled: true });
    })();
    return () => {
      controller.abort();
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [rpc, photo, thumb]);
  return images;
}

function ViewerPhoto({ rpc, photo, thumb, preview, close, navigate }: {
  rpc: Rpc; photo: PhotoRef; thumb?: Blob; preview: PreviewRef; close(): void; navigate(direction: -1 | 1): void;
}) {
  const images = useViewerImages(rpc, photo, thumb);
  useEffect(() => {
    const blob = images.thumb?.blob ?? images.full?.blob;
    if (blob) preview.current = { id: photoIdentity(photo), blob };
  }, [images, photo, preview]);
  const stage = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const drag = useRef<{ origin: Point; view: View; multi: boolean; moved: boolean }>(null);
  const pinch = useRef<{ center: Point; distance: number; view: View }>(null);
  const lastTap = useRef<{ point: Point; at: number }>(null);
  const current = useRef(fitted);
  const [view, setView] = useState(fitted);
  const [tracking, setTracking] = useState(false);
  const [aspect, setAspect] = useState((photo.asset.width || 4) / (photo.asset.height || 3));

  function transform(next: View) {
    current.current = next;
    setView(next);
  }

  useEffect(() => {
    const element = stage.current!;
    const fit = () => transform(fitted);
    const watcher = new ResizeObserver(fit);
    watcher.observe(element);
    return () => watcher.disconnect();
  }, []);

  function confine({ scale, x, y }: View) {
    const box = stage.current!;
    const image = picture.current!;
    const maxX = Math.max(0, (image.offsetWidth * scale - box.clientWidth) / 2);
    const maxY = Math.max(0, (image.offsetHeight * scale - box.clientHeight) / 2);
    return { scale, x: clamp(x, -maxX, maxX), y: clamp(y, -maxY, maxY) };
  }

  function zoom(base: View, from: Point, to: Point, target: number) {
    const scale = clamp(target, 1, 5);
    if (scale === 1) return fitted;
    const bounds = stage.current!.getBoundingClientRect();
    const center = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    const ratio = scale / base.scale;
    return confine({
      scale, x: to.x - center.x - (from.x - center.x - base.x) * ratio,
      y: to.y - center.y - (from.y - center.y - base.y) * ratio,
    });
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    event.preventDefault();
    const point = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, point);
    setTracking(true);
    if (pointers.current.size === 1) drag.current = { origin: point, view: current.current, multi: false, moved: false };
    else {
      const [a, b] = [...pointers.current.values()];
      drag.current!.multi = true;
      lastTap.current = null;
      pinch.current = { center: midpoint(a, b), distance: Math.max(1, distance(a, b)), view: current.current };
    }
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(event.pointerId)) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, point);
    const gesture = drag.current!;
    if (pinch.current) {
      const [a, b] = [...pointers.current.values()];
      const start = pinch.current;
      transform(zoom(start.view, start.center, midpoint(a, b), start.view.scale * distance(a, b) / start.distance));
    } else {
      const delta = { x: point.x - gesture.origin.x, y: point.y - gesture.origin.y };
      gesture.moved ||= Math.hypot(delta.x, delta.y) >= 8;
      const { scale, x, y } = gesture.view;
      if (scale > 1) transform(confine({ scale, x: x + delta.x, y: y + delta.y }));
      else if (!gesture.multi && gesture.moved && event.pointerType === 'touch') {
        transform({ scale, x: delta.x * .32, y: Math.max(0, delta.y) * .42 });
      }
    }
  }

  function pointerEnd(event: PointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    const gesture = drag.current!;
    if (pointers.current.size) {
      pinch.current = null;
      drag.current = { origin: [...pointers.current.values()][0], view: current.current, multi: true, moved: true };
      return;
    }
    drag.current = null;
    setTracking(false);
    if (current.current.scale === 1) transform(fitted);
    if (event.type === 'pointercancel' || gesture.multi) return;
    const point = { x: event.clientX, y: event.clientY };
    const delta = { x: point.x - gesture.origin.x, y: point.y - gesture.origin.y };
    if (!gesture.moved && distance(point, gesture.origin) < 8) {
      const now = performance.now();
      const previous = lastTap.current;
      if (previous && now - previous.at < 320 && distance(previous.point, point) < 36) {
        transform(current.current.scale > 1 ? fitted : zoom(fitted, point, point, 2.5));
        lastTap.current = null;
      } else lastTap.current = { point, at: now };
    } else {
      lastTap.current = null;
      if (event.pointerType !== 'touch' || gesture.view.scale > 1) return;
      if (isDismissSwipe(delta)) {
        event.preventDefault();
        requestAnimationFrame(close);
      }
      else if (Math.abs(delta.x) >= 58 && Math.abs(delta.x) > Math.abs(delta.y) * 1.2) navigate(delta.x < 0 ? 1 : -1);
    }
  }

  return <div className="pa-journal__viewer-stage" ref={stage}
    onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd}>
    <div ref={picture} className={`pa-journal__viewer-picture${tracking ? ' is-tracking' : ''}`}
      style={{ aspectRatio: aspect, width: `min(100cqw, ${aspect * 100}cqh)`,
        transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}>
      {images.thumb && (!images.settled || images.full) && <img className="pa-journal__viewer-thumb" src={images.thumb.url} alt={images.full ? '' : 'Photo preview'}
        draggable={false} onLoad={event => {
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (!images.full && naturalHeight) setAspect(naturalWidth / naturalHeight);
        }} />}
      {(images.full || images.settled && images.thumb) && <img className="pa-journal__viewer-full" src={(images.full ?? images.thumb)!.url} alt="Photo" draggable={false} onLoad={event => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (naturalHeight) setAspect(naturalWidth / naturalHeight);
      }} />}
    </div>
    {!images.full && !images.thumb && <p className="pa-journal__viewer-status" role="status">
      {images.settled ? 'This preview is unavailable.' : 'Loading preview…'}
    </p>}
  </div>;
}

export function JournalViewer({ rpc, photo, thumb, selected, previous, next, pending, navigationFailed, onToggle, onClose, navigate }: {
  rpc: Rpc; photo: PhotoRef; thumb?: Blob; selected: boolean; previous: boolean; next: boolean; pending: boolean; navigationFailed: boolean;
  onToggle(preview?: Blob): void; onClose(): void; navigate(direction: -1 | 1): void;
}) {
  const dialog = useJournalDialog();
  function close() {
    dialog.current?.close();
    onClose();
  }
  const dismiss = useSwipeDismiss(close);
  const preview = useRef<{ id: string; blob: Blob }>(null);
  const { created, kind } = photo.asset;
  const date = created ? Date.parse(created) : NaN;
  return <dialog ref={dialog} {...journalDialogGestures} className="pa-journal__viewer" aria-label="Photo viewer"
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        navigate(event.key === 'ArrowLeft' ? -1 : 1);
      }
    }}>
    <header className="pa-journal__viewer-bar" {...dismiss}>
      <button type="button" className="pa-journal__quiet" onClick={close}>Close</button>
      <div className="pa-journal__viewer-date" aria-live="polite">
        {Number.isFinite(date) && <time dateTime={created!}>{captureDate.format(date)}</time>}
        {kind === 'video' && <span>Video preview</span>}
      </div>
      {kind !== 'video' && <button type="button" className="pa-journal__quiet" onClick={() => onToggle(preview.current?.id === photoIdentity(photo) ? preview.current.blob : thumb)}>
        {selected ? 'Remove from selection' : 'Add to selection'}
      </button>}
    </header>
    <ViewerPhoto key={photoIdentity(photo)} rpc={rpc} photo={photo} thumb={thumb} preview={preview} close={close} navigate={navigate} />
    <footer className="pa-journal__viewer-nav" aria-label="Browse photos">
      <button type="button" className="pa-journal__quiet" aria-label="Previous photo" disabled={!previous} onClick={() => navigate(-1)}>‹</button>
      <span role="status">{pending ? 'Loading photo…' : navigationFailed ? 'Couldn’t open this photo. Try again.' : ''}</span>
      <button type="button" className="pa-journal__quiet" aria-label="Next photo" disabled={!next} onClick={() => navigate(1)}>›</button>
    </footer>
  </dialog>;
}
