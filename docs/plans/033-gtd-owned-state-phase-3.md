# 033 Phase 3 — One disposable action cohort

Base commit `4b9e1e26481bfaf7f0142bcf7d684ed1f6aa49f7`. The cohort consists of one generated active project with a flat TODO list, one note-backed Area, and one `Errands` context. Area actions and the other GTD fields retain their legacy representations. [Phase 1 writer matrix](033-gtd-owned-state-phase-1.md) · [Phase 2 preview](033-gtd-owned-state-phase-2.md) · [ADR 0009](../adrs/0009-confirm-cohort-action-delivery.md)

## Selection and authority

For a disposable BB server only, supply the reviewed JSON manifest in `PA_GTD_DISPOSABLE_COHORT`. Use the exact deployed vault ID, logical root and settings folders, the Obsidian directory fingerprint, the generation marker and initial note hashes, and the reviewed stable project and Area declarations. The schema also names the single permitted same-folder rename destination. The synthetic fixtures show how to generate these values. Use `bb gtd cohort review` to inspect the bindings and `bb gtd cohort sync` for a checked catch-up. An unset variable leaves a fresh instance in legacy mode. A database already bound to a cohort requires its original manifest on reopen. [Manifest schema](../../plugins/gtd/adapters/cohort-vault.ts) · [Generated fixture](../../plugins/gtd/test/cohort.test.ts)

The first catch-up verifies the complete inventory, unique identity declarations, physical vault root, generation, and exact project, Area and context evidence. It seeds SQLite and records the ordered Obsidian baseline together. Subsequent catch-ups recheck source evidence, refuse ambiguous or structurally unsupported sections, and reconcile a fresh observed list against that baseline. A repeated current or held hash has no new action effect. Observations use an increasing durable identity, so a later verified return to earlier bytes can change state. Every catch-up rereads the current file through the checked Obsidian edge.

GTD action tools, CLI, panel controls, thread-start status updates, Inbox Zero commands, and the cohort portion of action browsing and History share the action application. Project-scoped lists and next actions read SQLite with zero vault inventory reads. They check the vault grant and generation marker for source access. Aggregate browse and History collection still enumerate legacy owners in the vault. A reviewed Area binding supplies the legacy Area path for display and roll-ups.

The cohort projects one action command at a time. SQLite retains the reviewed manifest, observations, request outcomes, journal, baseline and prepared save. The publisher reads before patching, uses a whole-note precondition, and changes only TODO. It advances the baseline from the exact operation receipt and then compares later human edits with that saved version. A pending or unconfirmed dispatch fences further writes. A durable commit is visible separately from the local-save outcome. Inbox Zero keeps its existing archive gate and request IDs.

## Writer routing and fences

| Phase 1 writers | Disposable behavior |
| --- | --- |
| Action list, add, edit, delete, completion undo, next action and thread-start status | GTD action application owns the cohort's action state. Versioned legacy line selections are translated from the SQLite view. |
| Action-to-project conversion and its undo | Fenced on the cohort before legacy writes. |
| Inbox Zero and other accepted GTD action commands | New requests carry the cohort scope and use the same application and receipt-backed delivery. Old pending target requests need attention. Previously applied outcomes retain their meaning. Activation also holds while Obsidian reports an unresolved legacy note-change ticket. |
| Project status, emoji, assignments, deferral, reactivation, Area rename and previous move recovery | Legacy property and move writes on the cohort are fenced. Legacy native moves and reactivation in the disposable mirror are fenced because their link rewrites can reach cohort files. The reviewed rename has its own checked move and receipt. |
| Area Standard, relationships, correspondence add, archive, snooze and refresh, Inbox Zero correspondence | Legacy writes to protected files are fenced at GTD's outbound note boundary. Pending correspondence has no separate publisher. |
| Person profiles, other projects and Areas | Legacy action and section writers still serve notes outside the protected paths. The fixture has no People dependency. |
| Obsidian note tools, Desktop, iCloud and direct file edits | Notes edited through these surfaces are observations. The disposable mirror's automatic Obsidian conflict sweep is fenced when the manifest is supplied to the host. Explicit conflict resolution remains an Obsidian operation. |
| BB thread references | Project and Area aliases resolve by kind and source. New associations can store the stable ID. Existing associations project to the verified current path, even when the old path acquires a different occupant. |

The reviewed rename covers a single landing note with no companion folder. The old path remains reserved as a cohort alias on compatibility action endpoints. The replacement stays outside action authority and is never adopted or overwritten by cohort sync. The native test checks one referring note updated by Desktop.

## Verification

- The GTD file-backed fixture exercises registered tools, CLI, panel RPCs, next actions and thread aliases. It covers an unrelated legacy project, old pending and duplicate requests, a rename and old-path reuse, a genuine return to identical content, stale and partial evidence, ambiguity and conflict holds, a concurrent edit before the save, a restart after the commit, and a lost save reply followed by a human edit. [GTD cases](../../plugins/gtd/test/cohort.test.ts)
- A disposable stock BB 0.50.1 instance loaded the worktree GTD plugin with a generated Obsidian RPC peer. It seeded the cohort, confirmed an action save, and listed the new action with zero inventory calls.
- Managed Obsidian Desktop used the real checked note, receipt and move implementations on generated files. The test exercised a GTD save, a manual file edit, and rename with an actual backlink rewrite. Its mirror grant used a synthetic iCloud RPC peer. [Desktop case](../../plugins/obsidian/test/desktop-links.test.ts)
- The iCloud integration used real Obsidian, GTD and Inbox Zero handlers with stock rclone 1.75.2 and a local replica. It delivered a replica edit to GTD, held archive while a committed action awaited publication, resumed the same approval after exact local saves, and verified the synced action on the replica. A conflict copy left both files intact. The integration supplies generated inventory rows and mail responses. [iCloud fixture](../../plugins/icloud/test/review-sync-fixture.mjs) · [Inbox Zero scenario](../../plugins/inbox-zero/test/review.test.mjs)
- GTD passed 187 package tests and 27 UI tests. Obsidian passed 153 package tests and eight scenarios, with one unrelated opt-in test skipped. Inbox Zero passed 146 package tests and six scenarios, and all nine opt-in cross-plugin tests passed. The standard iCloud suite passed 387 package tests and 46 scenarios, with the opt-in tests skipped. All four affected packages passed typecheck and build.
- Reproduce the native Desktop cohort case with `PA_OBSIDIAN_TEST_MANAGED=1 PA_GTD_TEST_NATIVE=1 npm test` from Obsidian. Run `RCLONE_TEST_BINARY=/path/to/rclone npm run test:sync` from Inbox Zero for the cross-plugin cases.

## Phase 4 dependencies

The runtime checks combine the boundaries in pairs. They leave a single stock BB instance with real Desktop, rclone and Inbox Zero together unverified, and use no Apple account or device. The observation protocol can distinguish consecutive checked file observations from retries and immediate write echoes. Attribution of physically republished historical bytes to a past writer remains unavailable through the current read contract. A lost save reply also needs readable exact-path receipt evidence. Receipt gaps hold publication.

Extend the reviewed identity rollout to raw legacy bookmarks, replacement-note routing after path reuse, History keys and other entities. Replace the writer fences with scoped routes, verified multi-note moves and complete link evidence. Add operator recovery and backup/restore rehearsal across generations and newer receipts, pending legacy request reconciliation, retention, and the wider action and Markdown formats. Production inventory and cutover remain Phase 4 work.
