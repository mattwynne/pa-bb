import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { clamp } from './journal-model.ts';
import type { Point } from './journal-model.ts';

type Zoom = (steps: number, from?: Point, to?: Point, previewScale?: number) => boolean;

function touchPair(touches: TouchList, bounds: DOMRect) {
  const [a, b] = [touches[0], touches[1]];
  return {
    point: { x: (a.clientX + b.clientX) / 2 - bounds.left, y: (a.clientY + b.clientY) / 2 - bounds.top },
    distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
  };
}

export function useGridGestures(
  scroller: RefObject<HTMLDivElement | null>, canvas: RefObject<HTMLDivElement | null>, zoom: Zoom,
) {
  const apply = useRef(zoom);
  apply.current = zoom;
  useEffect(() => {
    const element = scroller.current!;
    const surface = canvas.current!;
    let pinch: { bounds: DOMRect; from: Point; to: Point; top: number; distance: number; ratio: number } | undefined;
    let blockClickUntil = 0;
    let wheelDelta = 0;
    let wheelAt = 0;
    let wheelStepAt = -Infinity;
    const relative = (x: number, y: number) => {
      const box = element.getBoundingClientRect();
      return { x: x - box.left, y: y - box.top };
    };
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || !event.cancelable) return;
      event.preventDefault();
      const now = performance.now();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
      if (now - wheelAt > 180 || Math.sign(delta) !== Math.sign(wheelDelta)) wheelDelta = 0;
      wheelAt = now;
      if (now - wheelStepAt < 150) return;
      wheelDelta += delta;
      if (Math.abs(wheelDelta) >= 38) {
        apply.current(Math.sign(wheelDelta), relative(event.clientX, event.clientY));
        wheelDelta = 0;
        wheelStepAt = now;
      }
    };
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      event.preventDefault();
      const bounds = element.getBoundingClientRect();
      const { point, distance } = touchPair(event.touches, bounds);
      pinch = { bounds, from: point, to: point, top: element.scrollTop, distance, ratio: 1 };
      surface.getAnimations().forEach(animation => animation.cancel());
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!pinch) return;
      event.preventDefault();
      if (event.touches.length !== 2) return;
      const { point, distance } = touchPair(event.touches, pinch.bounds);
      pinch.to = point;
      pinch.ratio = distance / pinch.distance;
      surface.style.transformOrigin = `${pinch.from.x}px ${pinch.from.y + pinch.top}px`;
      surface.style.transform = `translate(${point.x - pinch.from.x}px, ${point.y - pinch.from.y}px) scale(${clamp(pinch.ratio, .78, 1.26)})`;
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (!pinch || event.type !== 'touchcancel' && event.touches.length >= 2) return;
      event.preventDefault();
      blockClickUntil = performance.now() + 350;
      const { from, to, top, ratio } = pinch;
      pinch = undefined;
      const scale = clamp(ratio, .78, 1.26);
      surface.style.transform = '';
      surface.style.transformOrigin = '';
      const steps = Math.abs(Math.log(ratio)) < .19 ? 0 : (ratio < 1 ? 1 : -1) * (ratio < .46 || ratio > 2.17 ? 2 : 1);
      if (event.type !== 'touchcancel' && steps && apply.current(steps, from, to, scale)) return;
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        surface.animate([
          { transformOrigin: `${from.x}px ${from.y + top}px`, transform: `translate(${to.x - from.x}px, ${to.y - from.y}px) scale(${scale})` },
          { transformOrigin: `${from.x}px ${from.y + top}px`, transform: 'none' },
        ], { duration: 150, easing: 'ease-out' });
      }
    };
    const onClick = (event: MouseEvent) => {
      if (event.detail && (pinch || performance.now() < blockClickUntil)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('touchstart', onTouchStart, { passive: false });
    element.addEventListener('touchmove', onTouchMove, { passive: false });
    element.addEventListener('touchend', onTouchEnd, { passive: false });
    element.addEventListener('touchcancel', onTouchEnd);
    element.addEventListener('click', onClick, true);
    return () => {
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('touchstart', onTouchStart);
      element.removeEventListener('touchmove', onTouchMove);
      element.removeEventListener('touchend', onTouchEnd);
      element.removeEventListener('touchcancel', onTouchEnd);
      element.removeEventListener('click', onClick, true);
      surface.getAnimations().forEach(animation => animation.cancel());
    };
  }, [scroller, canvas]);
}
