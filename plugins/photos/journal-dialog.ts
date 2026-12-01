import { useLayoutEffect, useRef } from 'react';
import type { PointerEvent, RefObject, SyntheticEvent } from 'react';
import { isDismissSwipe } from './journal-model.ts';
import type { Point } from './journal-model.ts';

export function useJournalDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return dialog;
}

export function useComposerViewport(dialog: RefObject<HTMLDialogElement | null>, body: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const sheet = dialog.current;
    if (!viewport || !sheet) return;

    function fit() {
      if (!sheet || !viewport || viewport.scale !== 1 || viewport.height <= 0) return;
      sheet.style.setProperty('--composer-height', `${viewport.height}px`);
      sheet.style.setProperty('--composer-top', `${viewport.offsetTop}px`);

      const focused = document.activeElement;
      const scroller = body.current;
      if (!scroller || !(focused instanceof HTMLElement) ||
        !focused.matches('input, textarea') || !scroller.contains(focused)) return;
      const field = focused.getBoundingClientRect();
      const visible = scroller.getBoundingClientRect();
      if (field.bottom > visible.bottom && field.height < visible.height) {
        scroller.scrollTop += field.bottom - visible.bottom + 8;
      } else if (field.top < visible.top && field.bottom <= visible.bottom) {
        scroller.scrollTop -= visible.top - field.top + 8;
      }
    }

    fit();
    viewport.addEventListener('resize', fit);
    // iOS can pan the visual viewport independently of resizing it.
    viewport.addEventListener('scroll', fit);
    return () => {
      viewport.removeEventListener('resize', fit);
      viewport.removeEventListener('scroll', fit);
    };
  }, [dialog, body]);
}

// BB's mobile pane also listens for swipes. A gesture inside a Journal
// dialog belongs to that dialog, including when it closes before touchend.
function keepGestureInDialog(event: SyntheticEvent) {
  event.stopPropagation();
}
export const journalDialogGestures = {
  'data-no-secondary-panel-swipe': '',
  onPointerDown: keepGestureInDialog,
  onTouchStart: keepGestureInDialog,
};

export function useSwipeDismiss(close: () => void) {
  const start = useRef<(Point & { id: number }) | null>(null);
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.pointerType !== 'touch' || !event.isPrimary || (event.target as Element).closest('button, a')) return;
      start.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      const origin = start.current;
      if (origin?.id !== event.pointerId) return;
      start.current = null;
      if (isDismissSwipe({ x: event.clientX - origin.x, y: event.clientY - origin.y })) close();
    },
    onPointerCancel() { start.current = null; },
  };
}
