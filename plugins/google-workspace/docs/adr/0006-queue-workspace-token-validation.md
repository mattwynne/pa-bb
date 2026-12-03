# 6. Queue bursts of Workspace token validation

Date: 2026-12-02

Status: superseded by [ADR 0007](0007-limit-workspace-calls-in-bb.md)

Builds on [ADR 0004: Use Workspace MCP behind a thin Google Workspace plugin](../../../../docs/adrs/0004-google-workspace-mcp.md).

## Context

Google Workspace reads can fail with HTTP 401 during a burst, then succeed one at a time without reconnecting. BB reuses a Google access token until it needs refreshing. Workspace MCP still validates each HTTP request with Google while its validation cache is off. Each [MCP adapter call](../../adapters/mcp.mjs) opens a client that can send a background request alongside a tool request. Four Calendar reads can therefore put more than four validations into a worker pool shared across accounts.

The pinned Workspace MCP verifier rejects new validations when its four workers are busy. The server can report that rejection as 401, which BB currently presents as a reason to reconnect. A controlled test reproduced the live pattern of three failures in a four-read burst followed by successful sequential reads. The incident logs did not capture worker occupancy, so a slow or failed Google identity check remains another possible cause.

## Decision

Put a short, bounded queue in the upstream external-token verifier and keep the validation cache disabled. The verifier owns the worker lifetime, including when an HTTP caller cancels while validation is still running. Queueing there lets short bursts wait for real worker capacity without extending how long the verifier trusts a previous check.

Return a distinct temporary-overload response (HTTP 503) before tool dispatch when the queue is full or the wait expires. Reserve 401 for confirmed credential rejection. Report a failed or timed-out Google identity lookup as a dependency failure. Distinguish background requests from the foreground tool request in BB diagnostics. BB continues to refresh tokens and submit each invocation once. The caller can choose to retry a known read after a transient failure. When a write may have reached Google, verify its outcome before attempting it again.

A short validation cache would reduce repeated Google checks, but cold bursts could still fail and revocations would take longer to reach the local verifier. More workers would raise the concurrency ceiling and increase pressure on Google. A BB-side concurrency limit could offer interim relief, but BB cannot reliably tell when an upstream validation worker finishes after cancellation.

## Consequences

**Easier**

- Short bursts can complete without asking the user to reconnect.
- An overload response tells the caller when waiting or retrying a read makes sense. A genuine authorization failure can still prompt account recovery.
- The verifier continues to consult Google for each admitted request, preserving the current revocation behavior.

**Harder**

- A read can now spend time waiting before token validation. One account’s burst can delay another on the shared queue. Every admitted request still calls Google. Bounded depth and wait time mean sustained overload still rejects requests.
- Cancellation and shutdown must preserve worker accounting. A cancelled request that already started validation still occupies its slot until the validation finishes.
- Delivery depends on an upstream change and a verified runtime upgrade. The upgraded runtime must handle cold concurrent reads, overload, cancellation and credential rejection, and preserve at-most-once submission when a write’s outcome is uncertain.
