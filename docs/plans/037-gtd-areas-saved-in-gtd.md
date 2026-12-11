# 037 — Save Areas and their Actions in GTD

**Status** · Delivered and running on local-path BB. Continues [036](036-gtd-projects-normal-update.md) and closes two of its known gaps. Supersedes the Area parts of [033's production TODO ownership](033-gtd-owned-state-production-todo.md).

## Owner decisions

1. **Areas follow Projects.** Obsidian is a one-way view of Areas, as it is of Projects ([ADR 0010](../adrs/0010-apply-gtd-project-changes-at-commit.md)). A change is applied when GTD commits it to SQLite.
2. **GTD never creates an Area note.** An Area whose note has gone keeps its Actions and reports `note_missing`. *Amended by [056](056-gtd-every-area-has-a-note-and-a-folder.md): GTD makes the landing note of a top-level Area that is only a folder, once, or adopts a note already there with the Area's ID. A note the owner removes after that is still not made again.*
3. **An Area GTD held keeps its Actions.** The import adopts held owner rows, with their open Actions.
4. **Area Action lists behave as Project Action lists do.** An edit to an Area's TODO section in Obsidian is taken in, as for a Project.
5. **The import is exact or waits.** If any Area's TODO section cannot be read exactly, the whole Area import waits and names the category.

## Outcome

After a normal GTD update and reload, the owner opens GTD and carries on. Every Area has a stable `area-<uuid>` ID, its title, its parent if nested, and its Actions. Projects are filed by Area ID. Old Area links, including the `.md` form of a folder Area, open the Area. Renaming an Area, filing a Project in a nested note, and adding, editing, completing and deleting an Area Action are each saved in SQLite first. Inbox Zero and agents can add an Action to a Project or Area as soon as GTD has saved it, and edit that Action straight away, while Obsidian is disconnected. While the import is waiting, the panel says why.

## Design

- **One write path.** Each Area command is an application function ([`application/areas.ts`](../../plugins/gtd/application/areas.ts)) that runs one transaction: update the Area, append a journal entry with the request ID and before and after values, record the request outcome, and mark the Area and the Projects filed in it for projection. Filing a Project in a nested note records the child Area in the same transaction and journal entry as the assignment. It creates no note. SQLite and in-memory stores implement the port.
- **One Action store.** Area Actions live in the same store and ownership registry as Project Actions, keyed by the owner's stable ID. Their TODO delivery and read-back are the Project ones.
- **Projection.** The slice 1 projector also handles Areas. A rename moves the Area note and its companion folder; child Areas and filed Projects follow, and each child's TODO delivery follows its note. GTD reserves the new path before it moves the note, so a rename interrupted after the note moved finishes on the next pass, with or without an `id`. A Project's Area links name the Area's current note. The projector never creates an Area note (until [056](056-gtd-every-area-has-a-note-and-a-folder.md), which makes a folder Area's landing note once) and never removes what it did not read.
- **Automatic import.** At startup, after the Project import, GTD imports every Area in one transaction and writes nothing to the vault. It records each note path as an alias, including the `.md` form of a folder Area, and rewrites Project Area references from paths to IDs. It adopts held owner rows and imports each TODO section exactly. It waits while an earlier request that touches an Area is unsettled, and while any owner row matches no Area. An unfinished legacy Area rename is history. If an Area cannot be imported exactly, nothing is imported; GTD logs the categories, shows them in the panel and `gtd catalog check`, and retries.
- **Existing references** resolve through the aliases. An unknown Area path stays unavailable.

## Not in this slice

- Creating, deleting or re-parenting an Area, or renaming a folder Area.
- Moving Area prose into GTD, or reading Area changes back from Obsidian beyond the TODO section.
- People, roles, relationships, correspondence, Area mail and Context definitions.
- An "Obsidian not yet updated" indicator in the panel.
- Harnesses, fences, cohorts or rehearsal modes.

## Known gaps

- ~~A folder Area has no landing note, so Obsidian does not show its Actions. GTD shows them.~~ Closed by [056](056-gtd-every-area-has-a-note-and-a-folder.md): a top-level Area that is only a folder gets its landing note, once.
- An Area note created directly in Obsidian after the import does not appear in GTD.
- A child Area GTD records after the import, by filing a Project in a nested note, starts with no Actions. A TODO section already in that note is not shown in GTD.
- An Area note without an `id` that is renamed or moved in Obsidian reports `note_missing`, and its TODO edits are no longer taken in. An Area note with an `id` is found and given back its GTD name.
- The Inbox Zero iCloud sync rehearsal runs with direct mirror access only. Its legacy file-mode runs are skipped: GTD imports and delivers Actions only through Obsidian's directory grant. Running the legacy paths again needs Obsidian Desktop.
- Code with no remaining caller, left for a later change: Obsidian's owned Project fields write (`writeOwnedProjectFields`, the `project_fields` replay type), the note identity check that serves it (`expectedNoteIdentity`), and checked moves.
- Tables no longer read or written, left in place. Dropping them is a separate decision:
  - `area_renames` (legacy Area rename plans; read once by the import as history);
  - `gtd_action_publications` and the other `gtd_action_*` tables of the removed queue-mode store (test databases only);
  - `action_save_evidence` is now read-only: it answers `gtd_inspect_action_save` for earlier saves and nothing writes it.

## Slice 3 removals

The Area rename planner and its `area_renames` path, checked Area TODO activation and release (`gtd ownership activate`, `release-preview` and `release`; `ownership status` and `sync` keep `--area`), the legacy Area path that read Areas and their TODOs from Obsidian, the browse-inventory branch that ran before the catalog existed, the SQLite Action store's queue mode, Action publication, the partial-inventory case in thread suggestions, and the guarded TODO-write branch with its legacy ID check and the Obsidian adapter's unused TODO and note-change writes. Non-test GTD source is 11709 lines, down from 12,034.

## Acceptance

[`features/areas.feature`](../../plugins/gtd/features/areas.feature) runs against the application with the in-memory and SQLite stores; its `@installation` scenarios run the plugin with Obsidian disconnected. [`features/projection.feature`](../../plugins/gtd/features/projection.feature) covers Area renames, child Areas, nested filing and a missing Area note. [`features/upgrade.feature`](../../plugins/gtd/features/upgrade.feature) imports Areas from a real SQLite file, including held owners, aliases, each category that makes the import wait, and an unfinished rename. With `PA_TEST_REVIEW_SYNC=1`, Inbox Zero's iCloud sync rehearsal runs its three families against the catalog.

## Done

The update is running in the owner's existing BB installation. A read-only check confirms the Project, Area and Action counts match the counts before the update (the held Area is expected to change), the first projection changed nothing in the vault, linked threads resolve, old Area links resolve, nothing is awaiting Obsidian, and no work is held. Record the running revision and the check in the iteration ledger.

Live GTD runs `436114b2`. Before the reload, a trial of the final build over fresh copies of the database and the vault's Areas and Projects folders imported 12 Areas and 5 child Areas, mapped all 78 Project filings to Area IDs, adopted all 9 Area owner rows including the held one, and wrote nothing to the copied vault through the first projection and one scheduled pass. The live import matched it: 17 Areas, one `.md` alias, nothing awaiting Obsidian or held. Project and Action counts and Action contents matched the backup. The held Area now shows its 3 open Actions. The 367 files in the Areas and Projects folders matched their pre-update checksums after both reloads. Every Area page opened by its old link and by its ID with the same Actions and Projects, the three threads linked to the folder Area's `.md` path resolve, and the post-import check found 0 problems. Rendered review at desktop and phone widths, and by keyboard, found one regression, a folder Area's standard showing a read error; it was fixed before delivery.
