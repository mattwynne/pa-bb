/* Generated from shared/connection-ui/components/ui/delayed-loading.tsx. Do not edit this copy. */
// BB desktop-v0.50.1 registry: @bb/delayed-loading.
import { useEffect, useState, type ReactNode } from "react";

const LOADING_REVEAL_DELAY_MS = 200;

export function DelayedLoading({ children }: { children: ReactNode }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timeout = window.setTimeout(
      () => setVisible(true),
      LOADING_REVEAL_DELAY_MS,
    );
    return () => window.clearTimeout(timeout);
  }, []);

  return visible ? children : null;
}
