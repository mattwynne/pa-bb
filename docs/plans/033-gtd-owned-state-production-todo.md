# Plan 033 · Production TODO ownership for one Active Project

This uses the action application and SQLite action store from Plan 033 and keeps the local-delivery contract in [ADR 0009](../adrs/0009-confirm-cohort-action-delivery.md). The operator selects one canonical Active Project. Its existing `id: project-<uuid>` must be unique among the configured Project landing notes. The production registry is separate from the disposable cohort and has one active slot. It opens on restart with the same source, configured folders, physical vault-root fingerprint and action checkpoint.

## Activate the reviewed Project

Install the reviewed GTD and Obsidian builds through the existing BB installation lifecycle. Check that both are running before previewing. The ownership controls use the configured vault and folders.

```sh
bb gtd ownership status
bb gtd ownership preview --project 'Projects/Active/Example.md'
bb gtd ownership activate --project 'Projects/Active/Example.md' --revision REVIEW_REVISION
bb gtd ownership status
```

Use the exact path and `reviewRevision` from the matching preview. A hold leaves authority where it was. Activation briefly queues new GTD writes and waits for previously entered workflows, including Inbox Zero admissions and delivery. It rechecks the prepared command revision, exact path and companion, unresolved legacy work, local Obsidian receipts, the Project identity, and the complete flat TODO section. Activation seeds SQLite in one transaction and keeps the current note bytes. Until the transition commits, other callers continue to see legacy authority.

Use normal GTD action reads and edits for the selected Project. Inbox Zero retains the original request IDs and the applied gate. A committed action can be visible while its exact Obsidian save is still pending. GTD checks an interrupted operation under its original save ID and uses Obsidian’s checked replay if the provider establishes nonpublication. A conflicting receipt or ambiguous observation holds the selected Project. Use `bb gtd ownership status` to inspect the durable hold and `bb gtd ownership sync` to reconcile and check outstanding delivery. Status reads SQLite only.

An `addedBy` follow-up needs the stable action binding from its original owned add in the same generation. Follow-ups crossing from legacy into ownership or from ownership into legacy can require attention. An old applied add retains its original outcome. Its approval record alone cannot identify a later same-title action.

## Release to the legacy writer

```sh
bb gtd ownership sync
bb gtd ownership release-preview --project 'Projects/Active/Example.md'
bb gtd ownership release --project 'Projects/Active/Example.md' --revision REVIEW_REVISION
bb gtd ownership status
```

Use the revision from the release preview. Release verifies settled work and reads the exact version back through the legacy section reader before returning authority. A pending request, uncertain receipt, changed revision, scope drift, conflict, or missing binding holds release. The registry and request evidence remain available after release. Reloads must keep the production-aware runtime while a Project is owned.

The selected Project’s conversion and conversion undo, rename, status move, deferral, and inbound moves onto its note or companion require release first. Supported Area, relationship and correspondence field writes use existing checked saves serialized with TODO work. The configured Project path remains canonical during ownership. If an independent Obsidian move breaks that binding, restore and verify the exact binding before attempting release. Native backlink edits from unrelated moves are observed as Obsidian edits. The regular path remains available for other Projects and Areas.

## Reproduce the verification

Run the file-backed fault and control checks from `plugins/gtd` with `node --import tsx --test test/project-action-ownership.test.ts`. To verify the installed path, set `BB_REVIEW_APP_ROOT` to the stock BB app package and run `node --import tsx test/project-action-ownership-smoke.ts`. The smoke script starts an isolated BB instance with the real GTD and Obsidian plugins, managed Obsidian Desktop, a generated mirror grant, and a synthetic Inbox Zero caller. It records the activation and release revisions and the checked save hash.
