# 036 — Ship SQLite-backed Projects through a normal GTD update

**Status** · In progress. Supersedes the verified inbound move and save gate parts of [035](035-standalone-gtd.md).

## Owner decisions

1. **Obsidian is a one-way view of Projects.** GTD writes Project state to Obsidian. Moving a note between status folders, renaming it or editing its Area links in Obsidian is not read back.
2. **A change is applied when GTD commits it to SQLite.** This includes requests from Inbox Zero. A confirmed Obsidian save is not a condition for `applied` on a GTD-owned Project. See [ADR 0010](../adrs/0010-apply-gtd-project-changes-at-commit.md).
3. **Release safety is a backup, not a rehearsal.** Back up, import automatically at startup and reload the live plugin.

## Outcome

After a normal GTD update and reload, the owner opens GTD and carries on. Every existing Project, its Actions, IDs, linked BB threads and settings are present. Every Project command that worked before still works and is saved in SQLite first: create, create from an Action, rename, assign Areas, mark Done, reopen, move to Someday, defer, reactivate when due, and add, edit, complete and delete a Project Action. BB panels, agent tools and Inbox Zero use the same commands. Obsidian catches up afterwards. GTD keeps working while Obsidian is disconnected.

## Design

- **One write path.** Each Project command is an application function ([`application/projects.ts`](../../plugins/gtd/application/projects.ts)) that runs one transaction: update the Project, append a journal entry with the request ID, command and before and after values, record the request outcome for retries, and mark the Project as needing projection. BB handlers, agent tools, the Inbox Zero RPC and the reactivation job call these functions. Status transitions, unique titles and deferral rules live there.
- **Ports.** The functions depend on a Project store and a projection. SQLite and in-memory stores and the Obsidian and no-op projections implement them.
- **Sync by end state.** A projector reads each marked Project, finds its note by last known path or GTD ID, and makes the vault match: create a missing note, move the note and companion folder to the folder and filename that the status and title require, and set the GTD-owned frontmatter (ID, Areas, deferral date). It records the path and clears the mark. It preserves other note content, is safe to rerun, and finishes an interrupted pass. While Obsidian is unavailable the mark stays. A failure is logged with a bounded reason and shown as "Obsidian not yet updated". It never blocks or reverts a GTD change.
- **Project Actions** keep their Plan 033 store and TODO delivery. Commands on a GTD-owned Project report `applied` at commit. The TODO binding follows the note when the projector moves or creates it.
- **Automatic import.** At startup, if the SQLite catalog is absent and a vault is configured and readable, GTD imports the complete catalog in one transaction and then serves it. If the vault cannot be read completely, or specific Projects prevent import, GTD keeps serving the previous way, retries at the next start and reports the reason in its log and catalog status.
- **Existing references** resolve: path-based Project references and thread links map to the stable Project ID through import aliases.
- Inbox Zero's Project status RPC keeps its shape. A prepared change is a request ID; applying it runs the status command.

## Not in this slice

- Reading Project changes back from Obsidian, verified or not.
- Any save gate that waits for Obsidian.
- SQLite ownership of Areas, Area Actions, People, roles, Context definitions or correspondence.
- Changes to how the Markdown TODO section is reconciled.
- Rollback to an older binary, multiple vaults, or concurrent users.
- New rehearsal harnesses, cohorts, fences, shadow imports or cutover manifests.

## Known gaps

Left for a later slice. [037](037-gtd-areas-saved-in-gtd.md) closes the gaps on adding an Action to a just-created Project and on the waiting panel, ports the Inbox Zero iCloud sync rehearsal, and removes GTD's test-only paths.


- A Project note created directly in Obsidian after the import does not appear in GTD. Create Projects through GTD.
- The panel does not yet show when Obsidian has not caught up with a Project. `gtd_list_projects` reports `obsidian: "not_updated"` and `gtd catalog status` gives counts.
- The projector does not re-read a note just before each write, and does not check that an owned row still matches the note's `id`. Nothing observed depends on this; it is listed, not built.
- Inbox Zero cannot add an Action to a Project it has just asked GTD to create until Obsidian has that Project's note. This goes against the rule that a change is applied once GTD has saved it. The Areas slice takes it up.
- While the import is waiting, the panel shows a generic load error. Only the tools and the CLI (`gtd catalog status`) give the reason.
- Upgrading an installation that has not imported yet: run the slice 1 version until its import completes, then upgrade. Slice 2 no longer has the legacy path that settles state older versions left behind. In the first two cases below, the import waits indefinitely; in the third, it completes but loses the date:
  - an Inbox Zero Action change queued against a Project path that is still pending;
  - a Project ownership row left in the middle of a move;
  - an unfinished legacy deferral or reactivation, which imports without its date.
- Nothing in a default suite runs Inbox Zero against GTD and Obsidian end to end. Each side is covered against the other's contract. The opt-in Inbox Zero iCloud sync rehearsal exercises the removed Obsidian-backed Project path. It is skipped until it is ported to the catalog in the Areas slice.
- Code with no remaining caller, left for a later change:
  - GTD's test-only paths: the browse inventory branch that runs before the catalog exists, and the SQLite action store's queue mode and its publications table.
  - Obsidian's write and move paths: the owned Project fields write and its replay type, the note identity check that serves it, checked moves with their replay type and tree revision, the plain move replay type, the owned-fields preview, and the vault directory evidence read.
  - The Project inventory correlation ID between GTD and Obsidian.
  - The `unconfirmed` state in GTD's change-Project result, which nothing returns.

## Slice 2 — delete the migration scaffolding

The migration code that never runs in production is gone: the disposable cohort, the shadow import, identity preview, cutover manifest and production-inspection fences, and the legacy Project path that read Projects from Obsidian and planned, applied and checked Project moves there. The `--project` ownership controls and move-readiness went with it, as did the prepare, apply and check Project change tools and Obsidian's `gtdStatusChange` move option. The owner notices nothing.

- Before the import completes, GTD shows no Projects, says the import is waiting and why, changes nothing in the vault, and tries again at the next start.
- Each catalog Project stays bound to its active ownership row; those rows are the catalog's binding and are never released. Area TODO ownership and its `--area` controls are unchanged.
- Tables used only by the removed code are left in place, unread. Dropping them is a separate decision.

## Acceptance

[`features/projects.feature`](../../plugins/gtd/features/projects.feature) runs against the application with the in-memory and SQLite stores. [`features/projection.feature`](../../plugins/gtd/features/projection.feature) runs the Obsidian projection over a fake vault boundary. [`features/upgrade.feature`](../../plugins/gtd/features/upgrade.feature) uses a real SQLite file.

## Done

The update is running in the owner's existing BB installation. A read-only check confirms the imported Project count matches the count before the update, the first projection changed nothing in the vault, linked threads resolve, and no work is held. Record the running revision and the check in the iteration ledger.
