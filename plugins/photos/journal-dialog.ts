import { useLayoutEffect, useRef } from 'react';
import type { PointerEvent, SyntheticEvent } from 'react';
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
