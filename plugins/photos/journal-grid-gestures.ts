import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import type { Point } from './journal-model.ts';

export type GridGestures = {
  begin(point: Point, held?: number[]): boolean;
  move(point: Point, ratio: number): void;
  end(cancelled: boolean): void;
};

type SafariGesture = MouseEvent & { scale: number };

function midpoint(touches: TouchList, bounds: DOMRect) {
  const [first, second] = [touches[0], touches[1]];
  return {
    point: { x: (first.clientX + second.clientX) / 2 - bounds.left, y: (first.clientY + second.clientY) / 2 - bounds.top },
    distance: Math.max(1, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)),
  };
}

export function useGridGestures(scroller: RefObject<HTMLDivElement | null>, gestures: GridGestures) {
  const controller = useRef(gestures);
  controller.current = gestures;
  useEffect(() => {
    const element = scroller.current!;
    let source: 'touch' | 'wheel' | 'safari' | undefined;
    let bounds: DOMRect;
    let distance = 1;
    let wheelLogRatio = 0;
    let blockClickUntil = 0;
    let timeout: ReturnType<typeof setTimeout>;
    let frame = 0;
    let latest: { point: Point; ratio: number } | undefined;
    const relative = (x: number, y: number) => ({ x: x - bounds.left, y: y - bounds.top });

    function flush() {
      cancelAnimationFrame(frame);
      frame = 0;
      if (latest) controller.current.move(latest.point, latest.ratio);
      latest = undefined;
    }
    function update(point: Point, ratio: number) {
      latest = { point, ratio };
      if (!frame) frame = requestAnimationFrame(flush);
    }
    function finish(cancelled = false) {
      clearTimeout(timeout);
      if (!source) return;
      // The last move can arrive in the same frame as touchend.
      flush();
      if (source === 'touch') blockClickUntil = performance.now() + 350;
      source = undefined;
      controller.current.end(cancelled);
    }
    function start(kind: typeof source, point: Point, held?: number[]) {
      if (!controller.current.begin(point, held)) return false;
      source = kind;
      return true;
    }

    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (source && source !== 'wheel') return;
      if (!source) {
        bounds = element.getBoundingClientRect();
        if (!start('wheel', relative(event.clientX, event.clientY))) return;
        wheelLogRatio = 0;
      }
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
      wheelLogRatio = Math.max(-5, Math.min(5, wheelLogRatio - event.deltaY * unit * .006));
      update(relative(event.clientX, event.clientY), Math.exp(wheelLogRatio));
      clearTimeout(timeout);
      timeout = setTimeout(finish, 180);
    };
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 2 || source === 'touch') return;
      if (source) finish();
      bounds = element.getBoundingClientRect();
      const pair = midpoint(event.touches, bounds);
      const held = Array.from(event.touches).flatMap(({ target }) => {
        const slot = target instanceof Element && target.closest<HTMLElement>('[data-grid-slot]')?.dataset.gridSlot;
        return typeof slot === 'string' ? [Number(slot)] : [];
      });
      if (!start('touch', pair.point, held)) return;
      distance = pair.distance;
      event.preventDefault();
    };
    const onTouchMove = (event: TouchEvent) => {
      if (source !== 'touch') return;
      event.preventDefault();
      if (event.touches.length !== 2) return;
      const pair = midpoint(event.touches, bounds);
      update(pair.point, pair.distance / distance);
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (source !== 'touch' || event.type === 'touchend' && event.touches.length >= 2) return;
      event.preventDefault();
      finish(event.type === 'touchcancel');
    };
    // Safari also delivers proprietary desktop trackpad gesture events. On
    // touchscreens the two-touch stream already owns the gesture.
    const onSafariGesture = (event: Event) => {
      event.preventDefault();
      if (source === 'touch' || source === 'wheel') return;
      const { clientX, clientY, scale } = event as SafariGesture;
      if (event.type === 'gesturestart') {
        bounds = element.getBoundingClientRect();
        start('safari', relative(clientX, clientY));
      } else if (source === 'safari') {
        if (event.type === 'gestureend') finish();
        else if (scale > 0) update(relative(clientX, clientY), scale);
      }
    };
    const onClick = (event: MouseEvent) => {
      if (event.detail && (source === 'touch' || performance.now() < blockClickUntil)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('touchstart', onTouchStart, { passive: false });
    element.addEventListener('touchmove', onTouchMove, { passive: false });
    element.addEventListener('touchend', onTouchEnd, { passive: false });
    element.addEventListener('touchcancel', onTouchEnd);
    const safariEvents = ['gesturestart', 'gesturechange', 'gestureend'];
    for (const event of safariEvents) element.addEventListener(event, onSafariGesture);
    element.addEventListener('click', onClick, true);
    return () => {
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('touchstart', onTouchStart);
      element.removeEventListener('touchmove', onTouchMove);
      element.removeEventListener('touchend', onTouchEnd);
      element.removeEventListener('touchcancel', onTouchEnd);
      for (const event of safariEvents) element.removeEventListener(event, onSafariGesture);
      element.removeEventListener('click', onClick, true);
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
    };
  }, [scroller]);
}
