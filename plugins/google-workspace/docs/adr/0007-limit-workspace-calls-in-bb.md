# 7. Limit concurrent Google Workspace calls in BB

Date: 2026-12-02

Status: accepted

Supersedes [ADR 0006: Queue bursts of Workspace token validation](0006-queue-workspace-token-validation.md). Builds on [ADR 0004: Use Workspace MCP behind a thin Google Workspace plugin](../../../../docs/adrs/0004-google-workspace-mcp.md).

## Context

Concurrent Workspace calls returned 401s and prompted users to reconnect. The same calls worked sequentially without reconnecting. A controlled test reproduced the pattern through validation saturation. The live logs did not measure worker occupancy. The pinned Workspace MCP already supports a larger external-token validation pool. The [upstream report](https://github.com/taylorwilsdon/google_workspace_mcp/pull/1183) documents the same failure pattern and the supported setting.

## Decision

Keep the queue in the [BB Workspace adapter](../../adapters/mcp.mjs), shared across callers and accounts. Admit three simultaneous MCP client operations, including tool catalogue discovery, and allow a bounded number to wait for capacity. Cancelled waiters leave the queue before dispatch. BB submits each invocation once and reports background authorization and overload responses separately from tool failures. Run the pinned Workspace MCP with eight validation workers and keep caching off. Eight workers leave headroom when each of three clients is validating a foreground request and a background request. Two repeats of the four-call calendar burst succeeded after the change.

This gives us a fix we can maintain and deploy in BB using Workspace MCP’s documented configuration. We considered maintaining a downstream verifier patch. It would queue at the precise point of validation and identify server saturation explicitly, but it would create a second runtime build to maintain and recheck on upgrades. Caching could cut repeat checks, with less immediate revocation detection.

## Consequences

**Easier**

- BB manages predictable concurrency across its own callers and can reject a full queue before dispatch.
- The published Workspace MCP package remains deployable through the existing pin and runtime lifecycle.

**Harder**

- Slow calls occupy slots for their full duration and can delay another account. The larger pool allows more simultaneous identity checks against Google.
- BB limits tool calls. Background requests and validation that outlasts cancellation still share the server’s worker pool. If that pool fills, the server can still report a 401.
