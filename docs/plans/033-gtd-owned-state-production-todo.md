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

Use normal GTD action reads and edits for the selected Project. Inbox Zero retains the original request IDs and the applied gate. A committed action can be visible while its exact Obsidian save is still pending. Normal GTD disposal stops new admissions and lets admitted workflows finish their remaining vault calls, subject to caller cancellation. Activation can hold on unresolved legacy work, including older Obsidian requests whose note path was never recorded.

GTD checks an interrupted save under its original ID. Obsidian’s replay requires the current vault revision, a ready filesystem, a recent UUIDv7, and a directory grant. It excludes another in-flight section save with the same ID and checks for pending intent, local ledger entries, and legacy save or move receipts. It then uses the original hash. A correlated refusal after an independent edit lets GTD reconcile the current bytes and prepare a new attempt. An uncertain reply without a conclusive exact receipt, a mismatch, or an ambiguous observation holds the selected Project. Use `bb gtd ownership status` to inspect the durable hold and `bb gtd ownership sync` to check outstanding delivery. Status reads SQLite only.

An `addedBy` follow-up needs the stable action binding from its original owned add in the same generation. Follow-ups crossing from legacy into ownership or from ownership into legacy can require attention. An old applied add retains its original outcome. Its approval record alone cannot identify a later same-title action.

## Release to the legacy writer

```sh
bb gtd ownership sync
bb gtd ownership release-preview --project 'Projects/Active/Example.md'
bb gtd ownership release --project 'Projects/Active/Example.md' --revision REVIEW_REVISION
bb gtd ownership status
```

Use the revision from the release preview. Release verifies settled work and reads the exact version back through the legacy section reader before returning authority. A pending request, uncertain receipt, changed revision, scope drift, conflict, or missing binding holds release. The registry and request evidence remain available after release. Reloads must keep the production-aware runtime while a Project is owned.

The selected Project’s conversion and conversion undo, rename, status move, deferral, and inbound moves onto its note or companion require release first. Path fencing also covers note creation inside its companion and correspondence replay on its canonical note. Supported Area, relationship and correspondence field writes use existing checked saves serialized with TODO work.

The configured Project path remains canonical during ownership. GTD refuses TODO mutations at another path in the same vault carrying the bound Project ID. The ID check is tied to the write’s whole-note hash. An existing exact Inbox Zero save can still settle from its original receipt. Other Projects and Areas keep their legacy writers. Reads at an alternate path can still show the Markdown on disk. Independent Obsidian edits and moves remain possible. If an independent move breaks the binding, restore the canonical path and ID, remove any duplicate identity in the configured Project folders, and sync before attempting release. Native backlink edits from unrelated moves are observed as Obsidian edits.

## Reproduce the verification

Run the file-backed fault and drain checks from `plugins/gtd` with `node --import tsx --test test/project-action-ownership.test.ts test/project-changes.test.ts`. From `plugins/obsidian`, use `PA_OBSIDIAN_TEST_MANAGED=1 PA_GTD_TEST_NATIVE=1 node --import tsx --test test/desktop-links.test.ts` to verify recovery through GTD and the real Obsidian handlers with managed Desktop. The fixture drops the initial write before Obsidian receives it, edits the note independently, and verifies the original replay refusal and the new checked save. Install both plugins’ development dependencies for that run.

Set `BB_REVIEW_APP_ROOT` to the stock BB app package and run `node --import tsx test/project-action-ownership-smoke.ts` from `plugins/gtd` to check the installed path in isolation. The script uses the real GTD and Obsidian plugins, managed Obsidian Desktop, a generated mirror grant, and a synthetic Inbox Zero caller. It records the activation and release revisions, the checked save hash, and results for a moved note, duplicate identity, and adjacent legacy writes.
