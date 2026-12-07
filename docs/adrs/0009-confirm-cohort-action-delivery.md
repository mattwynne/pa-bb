# 9. Separate the GTD action commit from local delivery

Status: accepted for the disposable cohort in Plan 033 Phase 3.

This decision succeeds [ADR 0008](0008-transfer-responsibility-at-mutation-acceptance.md)
for actions in the explicitly selected cohort. Its legacy handoff still applies
to other commands.

Builds on [ADR 0003](0003-layered-hexagonal-testing.md) and applies to the
[Plan 033 Phase 3 proof](../plans/033-gtd-owned-state-phase-3.md).

## Context

Obsidian edits and BB commands can change the same action. GTD needs a durable
order for those changes and a queryable result during a delivery outage. Waiting
for the file save to commit the action would tie both to Obsidian availability.
Treating a SQLite commit as delivery would weaken existing Inbox Zero approvals
that wait for the action to reach the local note.

## Decision

GTD commits the action, its request outcome, the journal and publication intent
in SQLite. Queries see that commit immediately. GTD owns pending delivery after
restart. Obsidian owns the checked note save and its durable receipt. iCloud
owns sync beyond the local save.

An accepted Inbox Zero request is a durable handoff. Its
`mutationOutcome = applied` requires the exact command to have a confirmed local
save or a checked observation that satisfies it without a write. A SQLite
commit can remain pending under that contract. Inbox Zero retains the approved
save-before-archive gate and retries using the same request ID. Previously
applied outcomes survive. Admitted legacy work without a settled result is
fenced at the cohort boundary and needs review.

After a lost save reply GTD uses the operation receipt's previous and saved
hashes to advance its Obsidian baseline. It then interprets the current note
against that baseline, including a human edit that arrived after the save.
When a receipt is missing, GTD can submit the original checked attempt only
when Obsidian can rule out an earlier effect or an outstanding attempt. The
original operation ID and checked inputs carry through recovery. Unresolved
evidence holds further delivery.

## Consequences

GTD can show a committed action while delivery is pending. Inbox Zero keeps
the same approval contract, and Obsidian and iCloud retain responsibility for
local file persistence and later cloud sync.

GTD must retain publication intent and a receipt-backed baseline across
restarts. Recovery can pause when a note changes, a receipt expires, or a
provider cannot establish the disposition of an earlier attempt.

The disposable slice keeps one direct command pending at a time for the
project. A newer observation can change the command's intended field before
delivery. In that case the archive gate stays held. The slice fences legacy
GTD writes to the bound Area and all legacy GTD moves in the mirror because
link rewrites can touch cohort notes. Those limits keep the writer boundary
small and make some otherwise independent operations unavailable.
