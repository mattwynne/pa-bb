# Plan 033 · Production TODO ownership for Projects and Areas

## Production rollout status

The one-time migration of existing Project and Area TODOs is complete and deployed at `7017903189242bd1dd03a36f404abadfc7096a72`. Verification compared action lists before and after import and cold-opened a managed post-import inspection backup. The backup remained fenced. Candidates with unresolved move evidence stayed outside the import. The deployed revision passed 278 GTD tests, 27 UI tests and 19 native Inbox Zero sync checks.

GTD is the TODO editor and Obsidian shows the resulting TODO view. Ongoing reconciliation of direct Obsidian TODO edits is outside the rollout contract. Supported Project moves preserve action IDs. Renaming an owned Area or converting an owned TODO requires a checked release. Save-gated Inbox Zero approvals wait for confirmed local delivery before archiving.

## Future Project status requirements

Implementation awaits user direction. In the deployed revision, GTD derives Project status from folders, Mark Done requires native completion, and task routes retain checked provider dependencies.

- GTD should read and commit stable Project and task state with Obsidian disconnected. Done and reopen should appear in GTD immediately, with Obsidian view delivery retrying separately.
- A receipt for a GTD-requested move can update only the confirmed file location and delivery evidence for that matching move. Project status remains controlled by the GTD status command, including when duplicate receipts arrive or a receipt arrives after reopen.
- With the integration enabled, a deliberately initiated manual Obsidian status move may serve as a verified input to the normal GTD status command. Hold ambiguous observations for verification.
- Inbox Zero continues to archive a save-gated conversation only after confirmed local delivery.

## Original Active Project ownership rollout

The production registry assigns a canonical Active Project's TODO to the existing GTD action store. Each Project needs a unique `id: project-<uuid>` among the configured Project landing notes. The registry binds its exact mirror source, configured vault root and folders, physical vault-root fingerprint, note path and generation.

The upgrade copies the pilot checkpoint in one SQLite transaction. Its generation, stable action IDs, command identities, pending save and request outcomes carry forward. The original checkpoint is preserved in `gtd_production_v1_checkpoint`. The original action and request tables continue to serve the production registry. An index reserves the old table name so the pilot binary fails at startup on upgraded data, including after all owners are released. BB can retain the current runtime after a failed hot reload. Check the plugin’s status detail for that failure. Use the current build for recovery and release. A binary rollback requires a separately reviewed restore of compatible pre-upgrade data and reconciliation with any note edits made since that backup.

### Review and activate

Install the reviewed Obsidian build before the matching GTD build through the existing BB installation lifecycle. The ownership controls use the configured vault and folders.

```sh
bb gtd ownership status
bb gtd ownership preview --project 'Projects/Active/Paint.md' --project 'Projects/Active/Measure.md'
bb gtd ownership activate --project 'Projects/Active/Paint.md' --revision PAINT_REVISION \
  --project 'Projects/Active/Measure.md' --revision MEASURE_REVISION
bb gtd ownership status --project 'Projects/Active/Paint.md'
```

Review up to 16 exact note paths together. The batch shares a complete Project inventory scan and its recheck. Each returned result gives the exact path and either a review revision or a hold reason. Activate any reviewed subset with one revision per path in the same order. Activation returns a result for each path. A stale revision or hold keeps authority where it was for that Project. An eligible Project can activate in the same batch.

Activation briefly queues new GTD writes and drains admitted workflows, including Inbox Zero admissions and delivery. It checks each Project's identity, path, companion, whole-note version, flat TODO section, and unsettled GTD and Obsidian work. Apply also requires a fresh Obsidian scope grant with the exact reviewed fingerprint. GTD persists that access decision before seeding the action store and registry in one transaction per Project. The note bytes stay intact. A provider without the scope RPC, a denied scope or a different fingerprint holds activation. Older unresolved Obsidian requests with no recorded path can hold cutover until their scope is established.

### Read and recover

Ordinary TODO lists, next actions, browse and History use the committed SQLite projection for owned Projects. They share an exact grant check for the selected vault root for up to five seconds. A verified removal, missing vault root or `.obsidian` marker, or a replaced binding fences local reads, including across GTD restarts. An I/O failure or stale admission retains the last confirmed decision. Migration seeds the pilot’s recorded grant only for the matching active binding without a scope hold or a newer access decision. A missing access decision requires a successful grant. Local projections use neither Project inventory scans nor per-note provider reads. Legacy browse still uses its existing inventory to discover notes.

The scheduler reconciles up to 16 owners per minute in rotating pages. It reuses a complete inventory for the same configured scope and physical root for up to five minutes from the start of the scan. A scheduled scan gets up to 12 seconds, leaving time for delivery if the catalog stalls. The next scheduled page retries an incomplete scan. Collision detection depends on both the cached scan’s age and when a Project’s page runs. Run `bb gtd ownership sync --project 'Projects/Active/Paint.md'` to allow up to a minute for a fresh audit and reconcile that Project. Unqualified status and sync show bounded pages when several entries exist. Use `--offset` with the returned `nextOffset`. If an exact path exists in more than one source, use `--project` with `--source`. Status reads SQLite only.

Known duplicate identities, changed paths and unavailable Projects retain their records. A confirmed identity problem holds that Project’s delivery until a fresh complete audit verifies its binding. During incomplete coverage, previously verified owners can still reconcile and deliver when their exact scope, canonical path, ID, whole-note hash and any pending receipt checks pass. Status reports `inventory` for incomplete coverage when delivery otherwise succeeds. A receipt or access failure reports its own hold. An unrelated note with malformed frontmatter can conceal an ID, so the audit verifies IDs the catalog can parse. GTD blocks TODO writes through an alternate path carrying a bound ID, including legacy Inbox Zero delivery through Obsidian. Restore the canonical path and ID, resolve duplicate identities in the configured Project folders, and sync to recover.

Commands serialize per owner, including compatible Area, relationship and correspondence writes to its note. An action can be visible while its exact Obsidian save is pending. Inbox Zero keeps the original request ID and waits for the applied outcome before archiving. Previously applied outcomes survive. An `addedBy` follow-up needs the stable binding from its original owned add in the same generation. Follow-ups that cross ownership boundaries can require attention.

Recovery checks the original operation ID and receipt. Obsidian requires the current vault revision, a ready filesystem, a recent UUIDv7, a directory grant and evidence excluding a competing attempt or prior save. A proved refusal after an independent edit allows a fresh checked attempt under the same request. Uncertain or inconsistent evidence retains the original attempt. Normal disposal drains admitted work subject to caller cancellation. See [ADR 0009](../adrs/0009-confirm-cohort-action-delivery.md).

### Release one Project

```sh
bb gtd ownership sync --project 'Projects/Active/Paint.md'
bb gtd ownership release-preview --project 'Projects/Active/Paint.md'
bb gtd ownership release --project 'Projects/Active/Paint.md' --revision RELEASE_REVISION
```

Use the matching release revision. Release requires settled work and exact section parity through the legacy reader. A pending request, uncertain receipt, changed revision, conflict or missing binding holds release. The registry and request evidence remain available after release.

Path fencing covers moves onto an owned note or companion, creation inside an owned companion and correspondence replay on the owned note. Unowned Projects and Areas retain their legacy routes. Backlink changes from unrelated moves enter as independent Obsidian edits.

### Reproduce the verification

- From `plugins/gtd`, run `node --import tsx --test test/project-action-ownership.test.ts test/project-changes.test.ts`. The file-backed fixture retains the pilot's IDs, pending effect, original save operation and mutation outcomes across upgrade.
- From `plugins/obsidian`, run `node --import tsx --test test/host.test.ts test/filesystem-vault.test.ts` for scope results, excluded identities and legacy receipts. Run `PA_OBSIDIAN_TEST_MANAGED=1 PA_GTD_TEST_NATIVE=1 node --import tsx --test test/desktop-links.test.ts` for managed Desktop replay. That fixture drops the initial dispatch, makes an independent edit, and verifies the exact replay refusal and subsequent checked save.
- Set `BB_REVIEW_APP_ROOT` to the stock BB app package and run `node --import tsx test/project-action-ownership-smoke.ts` from `plugins/gtd`. The smoke installs the exact pilot source, generates a checked owner, restarts the disposable BB with the candidate source at the same install paths and uses managed Obsidian Desktop. It exercises three owned notes, interleaved Inbox Zero requests and dependents, a held batch candidate, duplicate and moved paths, and adjacent legacy delivery. It then opens the upgraded database with the exact pilot build, checks startup refusal, restores the current build and verifies the owners, actions, historical request outcomes and targeted release. Both plugins need their development dependencies for these checks.
