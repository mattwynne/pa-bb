# Plan 033 · Production TODO ownership for Active Projects

The production registry assigns a canonical Active Project's TODO to the existing GTD action store. Each Project needs a unique `id: project-<uuid>` among the configured Project landing notes. The registry binds its exact mirror source, configured vault root and folders, physical vault-root fingerprint, note path and generation.

The upgrade copies the pilot checkpoint in one SQLite transaction. Its generation, stable action IDs, command identities, pending save and request outcomes carry forward. The pilot table remains available for inspection at its pre-upgrade state. The original action and request tables continue to serve the production registry. Keep the production-aware GTD build running while any Project is owned. The pilot binary cannot interpret ownership added by this version.

## Review and activate

Install the reviewed Obsidian build before the matching GTD build through the existing BB installation lifecycle. The ownership controls use the configured vault and folders.

```sh
bb gtd ownership status
bb gtd ownership preview --project 'Projects/Active/Paint.md' --project 'Projects/Active/Measure.md'
bb gtd ownership activate --project 'Projects/Active/Paint.md' --revision PAINT_REVISION \
  --project 'Projects/Active/Measure.md' --revision MEASURE_REVISION
bb gtd ownership status --project 'Projects/Active/Paint.md'
```

Review up to 16 exact note paths together. The batch shares a complete Project inventory scan and its recheck. Each returned result gives the exact path and either a review revision or a hold reason. Activate any reviewed subset with one revision per path in the same order. Activation returns a result for each path. A stale revision or hold keeps authority where it was for that Project. An eligible Project can activate in the same batch.

Activation briefly queues new GTD writes and drains admitted workflows, including Inbox Zero admissions and delivery. It checks each Project's identity, path, companion, whole-note version, flat TODO section, and unsettled GTD and Obsidian work. It seeds the action store and registry in one transaction per Project and preserves the note bytes. Older unresolved Obsidian requests with no recorded path can hold cutover until their scope is established.

## Read and recover

Ordinary TODO lists, next actions, browse and History use the committed SQLite projection for owned Projects. They share a short-lived exact grant check for the selected vault root. An observed revocation or replacement fences local reads, including across GTD restarts. A temporary provider outage retains the last confirmed access decision. These reads use neither Project inventory scans nor per-note provider reads. Legacy browse still uses its existing inventory to discover notes.

The scheduler reconciles up to 16 owners per run in rotating pages. It shares checked Project identity evidence for the page and bounds simultaneous note work. Run `bb gtd ownership sync --project 'Projects/Active/Paint.md'` to audit and reconcile a specific Project now. Unqualified status and sync show bounded pages when several entries exist. Use `--offset` with the returned `nextOffset`. If an exact path exists in more than one source, use `--project` with `--source`. Status reads SQLite only.

Known duplicate identities, changed paths and unavailable Projects retain their records. A confirmed collision holds that Project's delivery until a complete audit verifies the binding again. Between audits, the checked canonical path, ID and whole-note hash continue to guard writes. GTD blocks TODO writes through an alternate path carrying a bound ID, including legacy Inbox Zero delivery through Obsidian. Independent Obsidian changes are discovered by scheduled or explicit audits and checked write observations. Restore the canonical path and ID, resolve duplicate identities in the configured Project folders, and sync to recover.

Commands serialize per owner, including compatible Area, relationship and correspondence writes to its note. An action can be visible while its exact Obsidian save is pending. Inbox Zero keeps the original request ID and waits for the applied outcome before archiving. Previously applied outcomes survive. An `addedBy` follow-up needs the stable binding from its original owned add in the same generation. Follow-ups that cross ownership boundaries can require attention.

Recovery checks the original operation ID and receipt. Obsidian requires the current vault revision, a ready filesystem, a recent UUIDv7, a directory grant and evidence excluding a competing attempt or prior save. A proved refusal after an independent edit allows a fresh checked attempt under the same request. Uncertain or inconsistent evidence retains the original attempt. Normal disposal drains admitted work subject to caller cancellation. See [ADR 0009](../adrs/0009-confirm-cohort-action-delivery.md).

## Release one Project

```sh
bb gtd ownership sync --project 'Projects/Active/Paint.md'
bb gtd ownership release-preview --project 'Projects/Active/Paint.md'
bb gtd ownership release --project 'Projects/Active/Paint.md' --revision RELEASE_REVISION
```

Use the matching release revision. Release requires settled work and exact section parity through the legacy reader. A pending request, uncertain receipt, changed revision, conflict or missing binding holds release. The registry and request evidence remain available after release.

Conversion and undo, rename, status moves, deferral, and moves onto an owned note or companion require release. Path fencing also covers creation inside an owned companion and correspondence replay on the owned note. Unowned Projects and Areas retain their legacy routes. Backlink changes from unrelated moves enter as independent Obsidian edits. Stable ID creation, folder-only Areas, wider writer coverage and ownership-aware moves remain subsequent slices.

## Reproduce the verification

- From `plugins/gtd`, run `node --import tsx --test test/project-action-ownership.test.ts test/project-changes.test.ts`. The file-backed fixture retains the pilot's IDs, pending effect, original save operation and mutation outcomes across upgrade.
- From `plugins/obsidian`, run `PA_OBSIDIAN_TEST_MANAGED=1 PA_GTD_TEST_NATIVE=1 node --import tsx --test test/desktop-links.test.ts`. The managed Desktop fixture drops the initial dispatch, makes an independent edit, and verifies the exact replay refusal and subsequent checked save.
- Set `BB_REVIEW_APP_ROOT` to the stock BB app package and run `node --import tsx test/project-action-ownership-smoke.ts` from `plugins/gtd`. The smoke installs the exact pilot source, generates a checked owner, restarts the disposable BB with the candidate source at the same install paths and uses managed Obsidian Desktop. It exercises three owned notes, interleaved Inbox Zero requests and dependents, a held batch candidate, duplicate and moved paths, adjacent legacy delivery and targeted release. Both plugins need their development dependencies for these checks.
