# 050 — GTD: remove what only an Obsidian-owned list could reach

**Status** · Delivered and running on local-path BB (2026-12-10). Follows up [048](048-gtd-actions-and-plugin-requests-one-operation.md#follow-up-remove-what-only-an-obsidian-owned-list-can-reach).

GTD owns every Action list. Plan 048 listed the code that only a list Obsidian owned could reach, and two RPC methods nothing calls. This slice proved each item dead, from the code and from counts of the owner's stored records, and removed it. It kept two items 048 had listed, because a front door still reaches them. Nothing a person or an agent can do behaves differently, except one answer: repeating an Action change that was saved through Obsidian now answers `saved_in_gtd`.

## The owner's records

The counts were taken from a consistent backup copy of GTD's database. They are counts only.

| Store | State | Count |
| --- | --- | --- |
| Action change requests (`direct:`) | `local` | 13 |
| | `applied` | 4, all from the day before this slice, on Lists GTD still holds |
| Plugin Action requests (`plugin:`) | `applied` | 4 |
| Either | `pending`, `needs_attention` | 0 |
| Request queue | `applied` | 7: 3 with the old Obsidian scope, 4 with a `production:` scope |
| | `pending`, or with a prepared change | 0 |
| Project requests | `applied` | 15. None names `action_kept` or `removal_unconfirmed`. |

What these records allow:

- **New records.** A change GTD commits is recorded `local` or `unchanged`; `commitAction` has no other caller. `pending` was written only by the Obsidian-era commit, whose last caller went in 037. `settle()` turns only `pending` rows into `applied` or `needs_attention`. So no new `pending`, `needs_attention` or `applied` record can be made.
- **The queue.** It delivers only `pending` rows. Every row accepted now is scoped to `gtd-catalog` and has no prepared change. A repeated request ID is answered from the queue's first answer, so no applied row is ever delivered again.
- **The 4 `applied` Action records.** These are the one stop condition. The Action tools accept an operation ID, so an agent repeating one of them with identical input would have been told `saved_locally_pending_sync`. By decision, such a repeat now answers `saved_in_gtd`. That is true: the save happened, and GTD's import took that list in. The records were left untouched.

## Removed, with the proof for each

| Item | Why nothing reaches it |
| --- | --- |
| `change`: `applied` answered `saved_locally_pending_sync`, `pending` and `needs_attention` answered `uncertain` | Only a repeated operation ID returns a stored state. No `pending` or `needs_attention` record exists or can be made. `applied` now answers `saved_in_gtd`; the two others answer `not_saved`/`unavailable`, as a guard. |
| `startThread`: "Check Obsidian receipt … to confirm the action status.", and the Obsidian success term | It marks the Action in progress under a new operation ID, so the change is never a repeat. |
| CLI: "Action saved locally in Obsidian.", "Save unconfirmed. Inspect its receipt before trying again." and the `uncertain` exit-code term | The CLI never passes an operation ID. |
| Tools: the Obsidian term in the thread-link evidence; Obsidian's section receipt in the answer type, with its `busy` words | The operation no longer returns either. |
| Panel: the `uncertain` branch of an Action change, and its Obsidian success term; `noteChange`'s Obsidian term for the completion undo | The contract no longer allows those answers. The undo is offered only by the commit callback, which a repeat never runs. |
| Delivery: a prepared change or a scope other than `gtd-catalog` needed attention; a `pending` list state retried; an `applied` one counted as applied | No queue row is pending. Rows accepted now have neither a prepared change nor another scope. The 4 `applied` plugin records belong to applied queue rows, which never deliver again. |
| Contract: `saved_locally_pending_sync` and `uncertain` in the Action change result, including the completion answer | No operation returns them, and GTD's panel is their only reader. |
| `readAreaActions` and `changeAreaAction`, their contract entries and their 2 classification rows (104 → 102) | No plugin in this repository calls them, and neither does GTD's panel. The search covered every file outside `node_modules`, `dist` and `.git`, and every GTD method Inbox Zero calls (`addAction`, `changeAction`, `mutationOutcome`). |
| The conversion's `action_kept` and `removal_unconfirmed`, and the panel's two cases | `convertToProject` returns only `converted`, `exists`, `blocked`, `changed` or `has_details`, and no stored Project request names either state. The panel still enters its unconfirmed state when the conversion's reply is lost. |

## What 048's inventory got wrong, kept

- **The delivery's check that an adding request belongs to the list's generation** (`plugin-requests.ts`). A front door reaches it. The 2 add_action rows accepted under the old Obsidian scope are applied in the queue but have no record in GTD's store. Inbox Zero's `changeAction` with `addedBy` naming one is accepted, and delivery answers `needs_attention` through this check. Without it, delivery would fall through and edit an Action by its words.
  - 2026-12-11. [Plan 057](057-gtd-retire-inbox-zero-rpcs.md) retires the request admission RPC. The generation check still applies when GTD delivers a stored request.
- **The panel's unconfirmed state, its "Save unconfirmed" alert, the Operation ID field and "Reload actions".** 048 counted these with the `uncertain` branch. A lost reply sets them: the change call, the conversion's undo and the conversion itself each enter the state when their call fails, and so does a conversion that answers `uncertain`. The rendered review exercises it ("Synthetic lost reply").

## Tests

New pins, in `test/action-replay.test.ts`, through `gtd_add_action`, `gtd_edit_action` and `gtd_delete_action`:
- **A lost reply.** The same operation ID with the same input answers the first save, writes nothing more and leaves the list as it was. This is what the tool descriptions and the `gtd-projects` skill promise. It passes on the code before the slice.
- **An `applied` record.** One is made in the test database from a change GTD committed, because no door can record `applied` any more. Repeating it answers `saved_in_gtd` with no second write. The same ID with other input answers today's `not_saved`, `changed`.

Pins removed, each with the branch it pinned:
- `operation-pins`, thread start: the `pending`, `needs_attention` and `applied` rows. They pinned the receipt warning and the Obsidian success term.
- `operation-pins`, delivery: the rows for a prepared change, `production:g1`, `production:g0`, list state `applied` and list state `pending`. They pinned the delivery checks. The row for another generation stays.
- `actions.test`, thread-link evidence: its `saved_locally_pending_sync` half, which pinned the tools' Obsidian term.
- The two RPC methods' pins:
  - `action-doors`: the `readAreaActions` and `changeAreaAction` assertions. The Area completion test keeps its `changeNoteAction` half.
  - `shutdown-doors`: 2 of its 57 door answers.
  - `actions.test`: `readAreaActions`. The Area change steps go through `changeNoteAction`, which answers them the same way.

Fixture: the rendered review's synthetic `changeNoteAction` answers `saved_in_gtd`.

Every other test passed with no expectation changed: 214 node tests (212 before, plus the 2 new pins), 35 UI tests, and 238 + 73 scenarios.

## What agents read

- **`gtd-projects` skill.**
  - "Inspect the operation receipt before retrying an uncertain save" became "After a lost reply, repeat the same request with the same operation ID: GTD returns its first outcome."
  - The separate Obsidian save ID for an unconfirmed action removal is gone.
  - The steps to recover an Action save's Obsidian receipt became one line: an Action save is committed in GTD, and `gtd_read_in_step` says why a note does not show it yet.
- **Tool descriptions.** Two changed, and no other tool's description did:
  - `gtd_create_project_from_action` ended "Inspect any unconfirmed outcome using its returned ID before retrying." It now ends "If the reply is lost, list the actions and projects before retrying."
  - `gtd_restore_converted_action` ended the same way. It now ends "If the reply is lost, list the actions before retrying."

  Neither answer carries an ID to inspect any more.
- **README.** An Area Action used to be applied when Obsidian accepted the save. It is now applied when GTD commits it.

## What stayed the same

The registered surface was compared with a capture taken before the slice, in a fake host. It differs only in:
- `readAreaActions` and `changeAreaAction`, their contract entries and their classification rows;
- `saved_locally_pending_sync` and `uncertain` in `changeNoteAction`'s output;
- `action_kept` and `removal_unconfirmed` in `createProjectFromAction`'s output;
- the two tool description sentences above.

The 47 tools are the same, in the same order. The 17 CLI rows are unchanged.

## Size

Non-test GTD source fell from 14,566 to 14,537 lines (−29).

## Known gaps

The review found five things this slice left. Each is dead or inconsistent, but no front door reaches a wrong answer through it. They are left for a later slice.

[Plan 065](065-gtd-remove-the-unreachable-request-queue.md) closed gaps 1, 2, 4 and 5, and the dead part of gap 3. The rest of gap 3 stays, because the note syncing of plans 061 to 064 calls it.

1. **Conversion and undo answers the server never gives.** The contract allows `createProjectFromAction` to answer `uncertain` or `no_area`, and `undoActionProjectRemoval` to answer `uncertain` or `changed`. The server returns none of them. The panel makes its own `uncertain` when a call fails, so that value would have to move to the panel's own type. Where: `plugins/gtd/contract.ts`, the `createProjectFromAction` and `undoActionProjectRemoval` entries.
2. **The request queue still carries a scope and a prepared change.** Every request accepted now has the `gtd-catalog` scope and no prepared change, but the queue still stores both, passes them to delivery and counts a prepared change when it decides whether a note is held. Delivery ignores both. Where: `plugins/gtd/core/mutations.ts` (the row type, the `run` signature, the delivery loop and the hold check), and the scope passed to `accept` in `plugins/gtd/application/plugin-requests.ts`.
3. **The Action store can still record a change as pending.** Nothing asks it to. The `pending` state, `settle()`, the sync's handling of a pending request, the `save_id` column, the pending part of the status row, `undelivered`, and the two `ListState` members `pending` and `needs_attention` only served a list Obsidian owned. They belong to how an Obsidian edit is taken in, which this slice did not change. Where: `plugins/gtd/adapters/project-action-ownership.ts` (`commitAction` with `'pending'` and `needsProjection`, `pending()`, `settle()`, `settleAttempt`, `statusRow`, `undelivered`) and `ListState` in `plugins/gtd/application/action-operations.ts`.
4. **Delivery and the other operations disagree about a stored `applied` record.** A repeated change and a repeated restore count it as saved. Delivery counts it as needing attention. No applied queue row is ever delivered again, so nobody sees the difference. Where: the last line of the Action branch of `deliver` in `plugins/gtd/application/plugin-requests.ts`.
5. **A delivery result nothing returns.** `unresolved` is in both delivery result types, and the queue treats it like `retry`. No delivery returns it. Where: `plugins/gtd/application/plugin-requests.ts` (the `Delivery` type) and `plugins/gtd/core/mutations.ts` (`MutationResult` and the delivery loop).

## Review

An independent read-only review looked for:
- a path, stored record, caller, panel state or CLI command that still reaches deleted code (it found none);
- anything left behind that only the deleted code used.

Its findings:
- **Fixed:** the skill text, the two tool descriptions, the README sentence, the `busy` words and the `areaActionInput` export.
- **Left:** its findings 4, 7, 8, 9 and 11, which are the five known gaps above.
- **A limit it noted:** a repeat of one of the 4 records answers `saved_in_gtd` only if its fingerprint matches today's binding. Otherwise it answers `changed`, as before. Either way it reaches no deleted code.

## Rendered review

- **The action modes** (`browser-flow`, `project-actions`, `project-actions-list`, `area-actions`, `action-contexts`, `create-project`) passed 12 of 12 on the build before the slice and on the build after it, twice each. The screenshots that differ between builds differ the same way between two runs of one build: a toast still sliding in, or a breadcrumb not yet loaded.
- **The unconfirmed state after a lost reply** is shown by `project-actions-list` ("Synthetic lost reply"): the "Save unconfirmed" alert, the Operation ID field and "Reload actions". It passes on the after build.
- **The default run** (every mode) first failed on both builds, at the same step: the `normal` mode at 1280 px, waiting for the Areas page after the sidebar preference reloads the app. The app refused connections at that moment and the GTD sidebar entry was missing; the server log was empty. Retried once on each build (origin/main before the slice, and the final build), it passed on both, with the same 54 checked steps. No open fault is recorded.

## Go-live

GTD was reloaded on 2026-12-10 at 15:25 UTC from the shared checkout, through BB's build and reload, with no import and no data change.

Before the reload:
- no Inbox Zero review was in progress, and the request queue held nothing pending or prepared;
- GTD had been quiet for nearly two hours;
- a consistent database backup was taken and checked, and the vault's Areas, Projects, People and Contexts folders were checksummed;
- the way back (reverting the task's commits, then a build and reload) was recorded;
- Inbox Zero's own tests and its iCloud sync rehearsal gave the same counts on origin/main and on the final build: typecheck clean, 6 scenarios, 152 tests passed with 6 skipped, and the rehearsal 9 passed, 0 failed, 3 skipped. In a pa-scratch job the rehearsal first failed on both builds: the job's long temporary directory made rclone's socket path longer than the iCloud plugin allows. It passed with a shorter temporary directory;
- the final build ran over fresh copies of the database and vault folders through one full audit rotation, beside the base build. Neither changed a list, count, hold or vault file, and neither attempted a write;
- every page section was captured.

After the reload, by reads only:
- every page section matched the capture;
- every scheduled job ran with the same coverage, and none was overdue;
- `gtd_read_in_step` was unchanged: in step, no holds, nothing waiting to be written;
- a fresh agent session was offered the same 47 tools in the same order, with the two new description sentences;
- no vault file changed, and GTD logged no warnings;
- a fresh backup showed the 4 `applied` Action records from before present and unchanged. None was replayed.
