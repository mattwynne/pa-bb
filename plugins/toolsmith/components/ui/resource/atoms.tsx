import type { ReactNode } from "react";
import { cn } from "../../../lib/utils.js";

export type ResourceStatusTone = "success" | "warning" | "error" | "muted";

export function ResourceStatus({
  tone,
  children,
}: {
  tone: ResourceStatusTone;
  children: ReactNode;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          tone === "success" && "bg-success",
          tone === "warning" && "bg-warning",
          tone === "error" && "bg-destructive",
          tone === "muted" && "bg-muted-foreground/50",
        )}
      />
      <span className="truncate">{children}</span>
    </span>
  );
}
