# Upgrading an existing Area catalog

GTD lists only Areas with a landing note or companion folder directly in the configured Areas folder. Notes inside those folders open in Obsidian as supporting material.

On startup, this version checks the catalog and each affected Obsidian note before it retires any Area. A Project still filed under a former Area moves to its top-level Area. Other filings, Project status, and Project and surviving Area IDs stay as they were. The destination inherits Actions, including completed Actions, with their existing IDs, text, and Contexts. A former Area’s note keeps its prose and supporting files. GTD removes the checkbox markers from the former TODO items before the destination receives its checkboxes.

GTD carries a Standard into an empty destination and combines compatible relationships. Differences that require a decision, such as two Standards or different roles for the same person, hold the upgrade. Earlier Area links, including links stored on BB threads, open the destination. The upgrade keeps the original records and history available for inspection.

## Before activation

1. Record the running GTD and Obsidian builds, the configured vault and folders, and the candidate GTD commit. Check the existing GTD catalog and the In step view. Let any affected Actions, Area renames, and note saves settle. Keep the GTD source watcher from applying the candidate ahead of the activation window.
2. Coordinate a quiet window with the people editing the affected notes. Stop or drain GTD through BB’s supported lifecycle before taking the final backup. Record one backup timestamp and preserve a consistent SQLite backup of GTD’s database using SQLite’s backup API or the platform’s consistent snapshot. Include committed data in the WAL. Take a matched backup of Obsidian’s save receipts and the configured vault files, including Project and Area notes and their supporting folders. Keep them together with a manifest of the builds, backup paths, timestamps and checksums. Check SQLite integrity on the backup copies and verify they open.
3. Trial the candidate in a disposable BB installation against copies of those backups, with the same vault ID and folder paths and its own file-writing access. Keep the clone disconnected from live sync and external accounts. Use the same Obsidian integration and backend as the intended deployment. A restored directory may have a different ownership fingerprint. If so, GTD holds the trial at the source check. Have the backup operator establish an authorized ownership binding for the isolated copy before retrying. Check the upgrade and projection against the original copies. A fresh synthetic import tests installation, while this rehearsal checks the particular catalog’s existing records.
4. With the backup verified and the rehearsal clear, apply the candidate through BB. Verify the migration before resuming routine editing.

## After activation

- Run `bb gtd catalog status`. For an upgrade with former Areas, `areaMigration.state` is `applied`. `retiredAreas` and `cleanupOperations` count the retired records and the recorded child note saves. A fresh install has no migration record.
- Page through `bb gtd areas --json` and `bb gtd projects --json` or their agent tools. Compare surviving Area IDs, Project IDs, status and filings with the backup. Check the expected destinations for both the residual filings and the Projects already reassigned.
- Compare open, in-progress and completed Actions, text and Contexts at each destination. Check the Standard, roles and linked thread list where they were present. Open a saved former Area link and check that it opens the destination. A note nested under an Area should still open in Obsidian and should be unavailable as a filing target in GTD.
- Let GTD’s normal projection and TODO audit run through the affected owners. Check In step for waiting writes or holds, inspect the destination note together with the former note, and confirm the projected checkbox is present once. Check that supporting prose and files match the backup. Verify the Obsidian save receipt or local read-back independently of cloud sync. Check the audit again after a restart in the rehearsal.

## If the migration is held

`bb gtd catalog status` gives the reason, the affected Area ID when known, and `cleanupOperations`. The regular GTD tools and background jobs wait. The GTD log records the stage and reason without note content.

If the count is zero, no child note save is awaiting recovery. Resolve the reported issue with the previous build or in Obsidian and rehearse again. Match the recorded ID to the backup inventory when the note path is in doubt. When the count is positive, some child removals may already be saved while the GTD catalog still has the original owners. Keep the previous build stopped. Check the recorded operation IDs in `gtd_area_flattening_writes` against Obsidian’s save receipts and the affected notes. Reloading the candidate resumes the same operations after checking their original versions and receipts. It cannot confirm an operation if the note or receipt changed unexpectedly.

For rollback, stop GTD and coordinate the Obsidian and sync writers first. Keep a separate copy of the post-attempt state and reconcile any edits made after the backup. Restore the matching pre-activation GTD database, affected vault bytes and compatible Obsidian receipt state as one recovery, then start the recorded previous build. Check the old Area IDs, Project filings, and both the GTD and Obsidian Action lists before resuming sync or edits. Restoring GTD alone after a child note save could cause the older version to take that removal in as an edit.
