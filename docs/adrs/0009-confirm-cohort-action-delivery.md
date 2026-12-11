# 9. Separate the GTD commit from local delivery

Status: accepted for the disposable cohorts in Plan 033 Phases 3 and 4. Its `applied` contract is superseded for Projects in the GTD SQLite catalog by [ADR 0010](0010-apply-gtd-project-changes-at-commit.md). Its Inbox Zero request handoff has no current door: GTD stopped accepting those requests in [Plan 057](../plans/057-gtd-retire-inbox-zero-rpcs.md) and removed their queue in [Plan 065](../plans/065-gtd-remove-the-unreachable-request-queue.md).

This decision succeeds [ADR 0008](0008-transfer-responsibility-at-mutation-acceptance.md)
within the explicitly selected cohort for its authoritative commands. The legacy
handoff still applies outside that scope.

Builds on [ADR 0003](0003-layered-hexagonal-testing.md) and applies to the
[Phase 3 proof](../plans/033-gtd-owned-state-phase-3.md) and
[Phase 4 rehearsal](../plans/033-gtd-owned-state-phase-4.md).

## Context

Obsidian edits and BB commands can change the same action. GTD needs a durable
order for those changes and a queryable result during a delivery outage. Waiting
for the file save to commit the action would tie both to Obsidian availability.
Treating a SQLite commit as delivery would weaken existing Inbox Zero approvals
that wait for the action to reach the local note.

## Decision

GTD commits domain changes, their request outcomes, the journal and publication
intent in SQLite. Queries see that commit immediately. This applies to actions,
roles, saved correspondence, Project creation and changes, and reviewed Person
bios in the explicitly selected scope. Verified observations import mapped
fields from Obsidian. The Area Standard remains a checked Obsidian write.
GTD owns pending delivery after restart. Obsidian owns the checked local save
or move and its durable receipt. iCloud owns subsequent sync.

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

Project updates can require several local effects. Each confirmed step survives
restart, and the Project command stays pending until all required effects
settle. A proved refusal of a retriable Project field save permits another
checked attempt with a new operation ID under the original request.

Creation and bio review have terminal refusal outcomes. On a proved creation
refusal GTD retains the request outcome and retires the proposed Project from
queries and identity bindings. A fresh request can reuse the title after
verified destination and thread reference checks. New thread associations bind
the stable Project ID. On a proved bio refusal GTD compensates the still-current
proposal in the same transaction as the refusal and journals the restored value.
A later accepted value takes precedence. Missing or ambiguous evidence keeps
the original operation held and its request ID reserved.

## Consequences

GTD can show committed values while delivery is pending. Inbox Zero keeps
the same approval contract, and Obsidian and iCloud retain responsibility for
local file persistence and later cloud sync.

GTD must retain publication intent and a receipt-backed baseline across
restarts. Recovery can pause when a note changes, a receipt expires, or a
provider cannot establish the disposition of an earlier attempt.

The disposable slice serializes direct commands per bound note. A newer
observation can supersede a pending change before delivery. In that case the
archive gate stays held. Legacy writes to owned notes and legacy GTD moves in
the mirror remain fenced because link rewrites can touch cohort notes. Standalone
moves use exact physical and identity evidence. Paired moves and callers that
require complete backlink effects need durable evidence for every affected item.
