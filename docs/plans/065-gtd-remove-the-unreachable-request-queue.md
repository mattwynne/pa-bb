# 065 — GTD: remove what nothing can reach in the request queue

**Status** · Delivered and running on local-path BB (2026-12-11).

GTD kept a queue for requests from another plugin (Inbox Zero's Review) to create a Project, add an Action or change one, and delivered them in order once a minute. [Plan 057](057-gtd-retire-inbox-zero-rpcs.md) removed the doors those requests came through; Inbox Zero now does that work through GTD's agent tools. Since then nothing could put a request in the queue. This slice removes what nothing can reach, and the leftovers [plan 050](050-gtd-remove-obsidian-owned-list-code.md#known-gaps) listed.

## What the stored data showed

Counted in a fresh backup copy of the owner's GTD database before building:

- **The request queue** (`gtd_mutations`): 7 rows, all from Inbox Zero, all `applied` (6 add-action, 1 project). None pending, none needing attention, none with a prepared change, a retry time or a dependency. Delivery acts only on pending rows, so it had nothing to do, and nothing could add a row.
- **The Action store's own requests** (plan 050 gap 3): 31 rows, 8 `applied` and 23 `local`. None `pending`, none `needs_attention`.

## What went

| Piece | Who could reach it | |
|---|---|---|
| Admission (`submit`, the queue's `prior`, `accept` and `outcome`) | No caller outside tests | Removed |
| Delivery, the `deliver-mutations` schedule, the `plugin_requests` job and its words | The schedule, every minute, finding no pending row | Removed |
| `mutationCommitState` RPC | No plugin; only GTD's own tests | Removed |
| `bb gtd mutations needing-attention` (and the `mutations` group) | 0 rows need attention and none can arise | Removed |
| `inspectReview` | Nothing, since plan 057 | Removed |
| The import's evidence from queue rows, and the digest of them nothing read (`legacyRevision`) | No row can hold a note; no stored value contains the digest | Removed |
| The queue's command schemas in `contract.ts` | Only the queue | Removed |
| Plan 050 gap 1: `uncertain` and `no_area` in `createProjectFromAction`'s answer, `uncertain` and `changed` in `undoActionProjectRemoval`'s | The server returns none of them | Removed from the contract; two panel branches for them gone |
| Plan 050 gaps 2, 4 and 5: the queue's scope and prepared change, delivery's view of a stored `applied` record, `unresolved` | Only in the queue and delivery | Gone with them |
| Plan 050 gap 3, the dead part: `commitAction`'s `state` parameter and `needsProjection` | Always `'local'`, so always false | Removed |

## What stayed, and why

- **Plan 050 gap 3, the rest.** `pending()`, `settle()`, `recordSave`, `save_id`, `settleAttempt`, `undelivered`, the status row's pending part and `ListState`'s `pending` and `needs_attention` read stored request rows and are called by the note-syncing code plans 061 to 064 built. An installation whose database holds an older pending row still has it settled.
- **The import's hold while a conversion's undo window is open**, now an Action operation (`ownershipEvidence`). The review found it can no longer hold anything (see Found and left).
- **The `pending_change` hold reason and its words.** The queue was one way to produce it. Obsidian reporting a change it has still to save on a Project note during the Project import is another (`adapters/owner-inventory.ts`, the `pending` evidence), and now has its own scenario in `upgrade.feature`.
- **`app.outcome`**, which `inspectReview` used: adding a conversation uses it.

## The table kept for its history

`gtd_mutations` and its index stay in an existing database exactly as they are, with their rows; no code reads them. A new database never gets the table. The old `plugin_requests` row in `gtd_job_runs` also stays; GTD reports only the jobs it has, so a stored run of a job it no longer has is not listed, counted or overdue (a scenario shows this).

## What an agent or the owner could notice

- **RPC:** `mutationCommitState` answers as unknown. `createProjectFromAction` and `undoActionProjectRemoval` list only the answers they give. Every other method is unchanged.
- **CLI:** `bb gtd mutations needing-attention` and the `mutations` group are gone. `bb gtd catalog status` lists one job fewer.
- **The in-step read and the Obsidian view:** the scheduled checks list loses "Saving requests from other plugins". Nothing else changes.
- **Agent tools:** none changed.
- **Schedules:** three BB schedules start GTD's jobs, not four.

## Going back

The previous build still starts on the database afterwards: the table, its index and its rows are untouched, and it creates nothing that already exists. On a copy, the final build ran through start-up and two full rotations, then the base build ran the same on the database it left: it delivered nothing, wrote nothing to the vault and agreed with Obsidian, and the stored request rows were byte-identical throughout. On a database the final build created, the previous build would create its empty table as it always did.

## How it was shown

- **The suite** passes at every commit. At the end: 342 unit tests (347 before), 455 scenarios and 72 extra scenario checks (454 and 72 before), 38 panel tests (37 before).
  - Removed: `test/stored-requests.test.ts`, which tested the queue; the late-ports test that a request before the queue is bound fails loudly; the operation-pins delivery test; the `mutationCommitState` calls in the shutdown, late-ports and offline door tests; the `mutations needing-attention` CLI calls; and the upgrade row "an Action for an Area is still waiting to be saved".
  - Changed: the operation-pins test of the import's undo-window hold now calls the Action operation; the CLI pins lose the removed command and the `plugin_requests` job; the rendered in-step review waits for another unrecorded job.
  - Added: the scenario "A stored run of a job GTD no longer has is not reported", written first and failing on the base build; the scenario "A Project note with a change Obsidian has still to save waits"; and a panel test that a conversion or undo whose reply is lost still shows the save unconfirmed with its operation ID, which passes on the base build's panel and contract too.
- **The server's answers (gap 1).** `convertToProject` returns `blocked` (not imported, no owner or view, an outcome other than applied or exists, or an error), `changed` (the note moved on), `changed` or `has_details` (from preparing the line), `exists` and `converted`. `restoreConverted` returns `unavailable` or `restored`. The write lock only throws. The RPC handlers return these unchanged, so the narrowed contract allows every answer the server gives.
- **Captures of the built plugin**, base against final:
  - the agent tools are byte-identical;
  - the RPC contract loses `mutationCommitState` and the dropped answers, and nothing else;
  - the CLI loses `mutations needing-attention`, and its help differs only by that line;
  - the offline classification loses those two entries;
  - the schedules lose `deliver-mutations`.
- **No caller is left.** A search of the repository finds each removed name only in numbered plans and the unused iCloud fixture.
- **A trial on fresh copies** of the owner's database and the vault's Areas, Projects, People and Contexts folders, through start-up and two full rotations (173 owners, 12 minutes each): lists, counts, holds, in-step and every table except job runs are identical between builds. No write was attempted, no vault file changed and the stored request rows are byte-identical throughout. The only difference is the `plugin_requests` job missing from the final build's job lists.
- **Each minute's work** on those copies, 24 quiet runs per build, alternating builds: median 228 and 225 ms on the base build, 217 and 237 ms on the final build.
- **Inbox Zero's own tests** give the same counts on both builds: 6 scenarios and 72 unit tests, all passing.

## Rendered review

One run of the build before the slice and one of the final build, every mode, in a disposable BB with synthetic data: both passed, with the same 54 checked steps. The in-step page's scheduled checks list differs only by the line "Saving requests from other plugins". The conversion and Actions modes, including the lost-reply state, pass unchanged.

## Review

An independent read-only review of the whole range found:
- **Fixed:** the rendered in-step review still waited for the removed job's words, so it would have failed. It now waits for project reactivation, another job GTD does not record. The reviewer re-read the fix.
- **Recorded, not changed:** the import's undo-window hold can no longer hold anything; the `legacy_pending` hold words describe the old source; plan 064 and the iCloud fixture name removed things; another database's pending request would be stranded. See Found and left.
- **Nothing found** in other plugins' callers, schedules and start-up, stored rows, the RPC contract, the CLI pins, the removed tests, plans 061 to 064, or logs.

## Go-live

GTD was reloaded on 2026-12-11 at 21:25 UTC from the shared checkout, through BB's build and reload, after 15 quiet minutes with no Inbox Zero review in progress and no owner with an Action change still to write. Reads only afterwards, over a full rotation:
- No Project, Area or Action changed, and no file in the vault's Areas, Projects, People or Contexts folders changed.
- The stored request rows (7 queue rows, 31 Action requests) and the old job's last run are byte-identical to just before the reload.
- GTD and Obsidian agree, with nothing held or waiting. Every job ran and none is overdue.
- The same three start-up log lines as the previous reload, and nothing else.
- A fresh agent session sees the same 48 GTD tools. `mutationCommitState` and `bb gtd mutations needing-attention` answer as unknown.
- Each minute's run start was recorded from 15 minutes before to 20 minutes after: none skipped. The reload added one start-up run, and the first reactivation after it started 4 s late; the rest were on time. The every-minute jobs took the same time before and after (TODO audit median 1,341 ms before, 1,275 ms after, 15 runs each).

## Found and left

- **The import's undo-window hold can no longer hold anything.** A conversion needs the import it would hold to have finished, and the undo window is keyed by the Project's or Area's ID, not a note path, so it never matches the note the import asks about. This was already so before the slice. The check (`adapters/owner-imports.ts` and `adapters/owner-inventory.ts`) is left for a later slice; it reads no stored data.
  - **2026-12-11:** removed in [067](067-gtd-wrong-answers-and-dead-branches.md#dead-branches-removed).
- **The `legacy_pending` hold words** still say a change from before GTD kept its own projects is being saved. Obsidian's own pending save is now the only source. Changing them would change what the in-step view says, which this slice does not do.
  - **2026-12-11:** changed in [067](067-gtd-wrong-answers-and-dead-branches.md#wrong-answers-corrected).
- **Another database with a pending request** in `gtd_mutations` would keep it, and nothing reports it any more. The owner's database has none, and none could be added since plan 057.
- `plugins/icloud/test/review-sync-fixture.mjs` names the `deliver-mutations` schedule and the `gtd_mutations` table, which GTD no longer has. No file in the repository uses this fixture. It belongs to another plugin and is left as it is.

## Size

Non-test GTD source is 18,056 lines, against 18,379 at the slice's base (−323), counted as `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd` outside `test/`, `features/`, `docs/` and `skills/`. Tests and scenarios: 255 lines removed, 129 added.
