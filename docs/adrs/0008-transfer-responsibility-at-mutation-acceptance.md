# 8. Transfer responsibility at mutation acceptance

Status: accepted. No current door: GTD stopped accepting these requests in [Plan 057](../plans/057-gtd-retire-inbox-zero-rpcs.md) and removed the queue that delivered them in [Plan 065](../plans/065-gtd-remove-the-unreachable-request-queue.md).

Succeeded for authoritative commands in the disposable GTD cohorts by [ADR 0009](0009-confirm-cohort-action-delivery.md).

Builds on [ADR 0003, Adopt a hexagonal architecture](0003-layered-hexagonal-testing.md).

## Context

An approved Inbox Zero checklist can create a GTD project, add an action, and
update the action after saving a reply draft. Today, parts of this workflow
interpret Obsidian save outcomes and read back the GTD change before continuing.
A two-way sync can be busy or discover a conflict later. Making Inbox Zero track
those conditions couples a mail decision to note storage and can leave it
reconciling work after the draft already exists. The existing ownership split is
documented in [ADR 0001](0001-provision-rclone-on-the-pa-host.md) and the
[Obsidian save guarantees](../../plugins/obsidian/README.md#source-and-save-guarantees).

## Decision

For project and action writes from Inbox Zero, acceptance transfers
responsibility from Inbox Zero to GTD and from GTD to Obsidian. A receiver
acknowledges only when it can finish or surface the accepted work after a restart.
An adapter can retry a failed delivery with the same request ID. The receiver
recognizes the same request and rejects reuse of the ID for a different command.

- **Inbox Zero** owns the approved checklist, the submission order, and what
  the approval permits next. A handoff step is satisfied when GTD accepts it.
  A save-before-archive step holds the archive until GTD reports that exact
  command applied. Existing or ambiguous approvals keep their archive gate.
  Inbox Zero uses the GTD request ID and domain outcome. A lost reply is a
  delivery problem for the adapter. Recovery of an action update after a saved
  draft starts with that update.
- **GTD** owns project and action commands, their order and dependencies, and
  any GTD decision that needs the user. Its public API uses GTD references and
  outcomes. Its Obsidian adapter translates the command and hands off the note
  change. GTD remains responsible for delivering it until Obsidian accepts.
- **Obsidian** owns local note persistence and any note-level recovery. For
  these commands, its existing durable local-save acknowledgement is the
  acceptance point. A dependent edit can then use the saved local note. File
  versions, receipts and storage operation IDs belong to Obsidian and its
  private coordination with iCloud. Obsidian surfaces note conflicts that need
  the user.
- **iCloud** owns the mirror, two-way sync, and sync recovery. It coordinates
  access to the mirror with Obsidian and surfaces sync failures directly to the
  user. Obsidian's acceptance is independent of cloud delivery.

For the first GTD implementation, use one table in the plugin's existing SQLite
database for accepted commands and a single background worker to resume pending
handoffs. Keep the approved domain command, its request ID and order, and the
handoff state. Keep unresolved commands and retain completed request identities
for the supported retry window. A retry outside that window cannot start a new
command. Existing Obsidian notes continue to supply the current project and
action state. We can evaluate [Emmett](https://github.com/event-driven-io/emmett)
separately if GTD later adopts event sourcing.

## Consequences

- Keeping note-save verification in Inbox Zero would require less tracking in
  GTD. Durable acceptance gives GTD the recovery work. Inbox Zero can continue
  an approved handoff while a note save waits for access to the mirror.
- The receiver must retain enough information to recover accepted work and
  recognize retries. Later commands wait inside GTD for their prerequisite to
  reach Obsidian. If that prerequisite needs attention, the dependent commands
  stay pending. An explicit handoff approval may permit archive before the edit
  is visible in Obsidian. A save-before-archive approval continues to hold it.
  The plugin responsible for the unresolved work surfaces it to the user.
- Obsidian and iCloud can change how they coordinate local writes and sync.
  They retain responsibility for surfacing unresolved conflicts and sync
  failures.
