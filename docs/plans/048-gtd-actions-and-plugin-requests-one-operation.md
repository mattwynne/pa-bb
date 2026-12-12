# 048 — Actions and plugin requests: one operation, every front door

**Status** · Delivered and running on local-path BB. Follows [046](046-gtd-projects-and-thread-links-one-operation.md).

Every user operation on an Action now has one operation function, and so does every request another BB plugin makes of GTD. Its RPC method, its agent tool and the panel each parse, call that function and format the answer. `server/actions.ts` only builds the operations and registers their doors. Nothing a person or an agent sees changed. The rule is set out in [ADR 0014](../adrs/0014-one-operation-every-front-door.md).

## Why

[046's table](046-gtd-projects-and-thread-links-one-operation.md#handlers-today) left 7 Actions RPC handlers, 3 of the 4 Action workflow tools, 4 of the 5 plugin-request handlers and `startActionThread` holding logic. The delivery the request queue runs was a closure inside the registration module. Two slice 11 gaps were also open: no test called a door after shutdown had begun, and the order of link changes on one thread was not pinned.

## The answer tests, first

Before any code moved, these files pinned every answer of these doors, through the doors BB registers, on synthetic data. Each covers success, every refusal, the exact words, the shape and the log line:

- `test/plugin-request-doors.test.ts`: `requestProjectCreation`, `addAction`, `changeAction`, `mutationOutcome` and `mutationCommitState` from a plugin caller, and their refusal of any other caller. It also runs the queue through eight scenarios: accepted, delivered, delivered twice, refused by the store, held behind the Areas import, a delivery that throws and is retried, a restart with a request queued and with one whose delivery had thrown, and two requests on one target applied in order. Each pins what the caller is told at each stage and what the store holds afterwards.
- `test/action-doors.test.ts`: the list reads, the panel's and the tools' changes, `changeAreaAction`, the project-name suggestion, conversion to a Project with its 60-second undo, and starting a thread from an Action, each through every door that offers it.
- `test/shutdown-doors.test.ts`: 57 door answers while GTD shuts down, for this slice's doors and the Projects and thread-link doors 046 moved.
- `test/link-order.test.ts` and two tests in `test/thread-suggestions.test.ts`: the order of link changes on one thread, including an explicit change overtaking an automatic one.

`test/doors.ts` gained a plugin caller and hooks that hold a thread spawn or a link write. The tests were committed passing on the code before the move. They were not edited afterwards; the review added one assertion block, which also passes on the code before the move. The existing suite passed throughout with no expectation changed.

## Handlers before and after

| Front door | Before | After |
| --- | --- | --- |
| `listActions`, `readNoteActions`, `readAreaActions` | Readiness check, list read, hold lookup and error words inline | `actions.readNote`; the panel's error words for the kind of note |
| `changeNoteAction`, `changeAreaAction` | Readiness, request ID, completion undo and outcome mapping inline | `actions.change`, with or without the completion undo; the panel's wording |
| `gtd_list_actions`, `gtd_add_action`, `gtd_edit_action`, `gtd_delete_action` and the `actions` CLI | The same logic through `actionPorts` | `actions.list` and `actions.change` |
| `suggestActionProjectName` and its tool | Inline | `actions.suggestProjectName` |
| `createProjectFromAction` and its tool | Inline, with the undo windows in the registration module | `actions.convertToProject` |
| `undoActionProjectRemoval` and `gtd_restore_converted_action` | Inline | `actions.restoreConverted` |
| `startActionThread` and `gtd_start_action_thread` | Inline in `server/threads.ts` | `actions.startThread` |
| `requestProjectCreation`, `addAction`, `changeAction` | One submit closure | `requests.submit` |
| `mutationOutcome`, `mutationCommitState` | Inline | `requests.outcome`, `requests.commitState` |
| The queue's delivery | A closure passed to `mutations()` | `requests.deliver`, which the queue calls |
| The import's ownership evidence | Inline | `requests.ownershipEvidence` |

The operations are in `application/action-operations.ts` (`actionOperations`) and `application/plugin-requests.ts` (`pluginRequestOperations`), each with its ports declared beside it. The request queue (`core/mutations.ts`) and where it is built did not change.

Two ports are bound after the operations are built, through `application/late.ts`:

- the request queue, which is built with `requests.deliver`;
- thread starts, which `server/threads.ts` builds after the Actions.

Both are bound while the plugin starts, before any door is registered or any schedule runs. Used before binding, either throws "GTD … was used before it was bound." and changes nothing (`test/late-ports.test.ts`). The undo window reads the clock through a port; an undo 59,999 ms after a conversion is restored, and one at 60,000 ms is unavailable.

GTD's error types (`GtdError`, `safeError`, `errorCodes`, `ActionChangedError`) moved to `domain/errors.ts`, so the operations can name them. `core/model.ts` re-exports them, and nothing else changed but imports. These pure helpers are injected rather than imported:

- The action-text parser (listing, preparing a conversion, splitting Contexts, linking Contexts). It is in `core/` and depends on zod and the Markdown parser, and Inbox Zero imports it as a package export.
- The digest, because `application/` may not import `node:` modules.

Each handler in `server/actions.ts` and `server/threads.ts` was read against the rule, one by one, and the review read them again. Each parses, calls one operation and formats its answer. What remains at the doors is formatting: the plugin-caller refusal shared by the five request methods, the panel's read and change wording, `listActions`' text-and-status map and the workflow tools' failure words. The workflow tools also report the call to the thread-suggestion observer, the door effect 046 kept.

## Differences between doors, kept

All four were decided at checkpoint 1 and are kept:

1. The panel's list reads add why Obsidian's note does not show the list (`notUpdated`); `gtd_list_actions` and the CLI do not. Listed under known gaps.
2. The panel's change offers a completion undo, words `nested_actions` as `unavailable`, hides the operation ID and turns a failure into `not_saved`/`unavailable`. The tools answer the raw outcome with its operation ID.
3. `changeAreaAction` offers no completion undo; `changeNoteAction` for the same Area does. Nothing calls `changeAreaAction` (below).
4. The four workflow tools answer a failure with fixed words where the RPC throws its message, and all but the suggestion tool report the call to the thread-suggestion observer.

The plugin-request methods have one door each.

## What stayed the same

Compared with the build before the slice, by capturing every registration in a fake host:

- The agent tools' names, parameter schemas, descriptions, presentation and order are identical.
- The RPC methods and contract, the CLI, schedules, services, mention providers, settings and the agent configuration are identical.
- The startup trace is identical, with handlers compared as a set.
- The offline classification table is identical: 104 entries, plus 17 CLI rows.

Inbox Zero's own tests and its iCloud sync rehearsal were run unedited against this build and against the build before. The counts are identical: typecheck clean, 6 scenarios and 47 steps, 152 node tests passed and 6 skipped, and in the sync rehearsal 5 passed, 4 failed and 3 skipped. The two GTD-command rehearsals pass. The four failures are the correspondence rehearsal, below.

## Size

Non-test GTD source is 14,566 lines, against the 14,418 at the slice's base (+148):

- **New behaviour: 0.**
- **Port declarations: +83.** `ActionPorts` and the types it names take 44 lines, and `PluginRequestPorts` 39.
- **Wiring: +31.** The port objects in `server/actions.ts` take 20 lines, `application/late.ts` 11 and the thread-start binding 1, less the queue's old construction line.
- **Domain move: +4.** The re-export from `core/model.ts` and the moved class.
- **Everything else: +30.** 23 are a doc comment on each operation and on the two format helpers. 7 are parameter types and return lines the operations need now that they no longer infer their input from the RPC contract.

The two port lists have 30 members. Two exist only because `application/` may not import `core/`: the action-text parser and the Context linker, which together carry four functions. One more, the digest, exists because `application/` may not import `node:`. The other 27 are stores, BB, the queue, write admission, the clock and new IDs, which ADR 0014 injects wherever the code lives. Moving the parser to `domain/` would shorten the lists by about six lines.

`server/actions.ts` went from 247 to 101 lines and `server/threads.ts` from 144 to 108. The logic that left them is in `application/action-operations.ts` (186 lines) and `application/plugin-requests.ts` (129), where the layering test covers it.

## Handlers today

Handlers holding logic other than parse, call one operation, format. This updates [046's table](046-gtd-projects-and-thread-links-one-operation.md#handlers-today):

| Subject | RPC | Tools | Module |
| --- | --- | --- | --- |
| People | 11 of 11 | 2 of 8 | `people.ts` |
| Projects and Areas | `inventoryRevision`, which spans every subject | none | `projects.ts`, `inventory.ts` |
| Actions | none | none | `actions.ts`, `threads.ts` |
| Plugin requests | none | — | `actions.ts` |
| Mail | 6 of 9 | — | `correspondence.ts` |
| Threads | none | none | `threads.ts` |
| CLI | 5 commands | | `cli.ts` |

## Known gaps

- **An agent listing Actions is not told that the list is held.** The panel's reads say why Obsidian's note does not show a list; `gtd_list_actions` does not. `gtd_read_in_step` lists every hold.
- **`changeAreaAction` and `readAreaActions` are entry points nothing calls.** No other plugin in this repository calls them, and neither does GTD's panel. Only GTD's tests and the offline classification name them. They were kept.
  - **2026-12-12:** removed in [050](050-gtd-remove-obsidian-owned-list-code.md). The `listActions` RPC, also unused, is removed in [067](067-gtd-wrong-answers-and-dead-branches.md#dead-branches-removed).
- **`mutationCommitState` answers `not_found` for an applied Project request.** It reports whether the Action store committed the request, and a Project request is committed in the Project catalog. No plugin in this repository calls it.

## Known faults, pinned and left

Each is today's behaviour, pinned by a test, and moved unchanged:

- **Four tools throw during shutdown instead of answering their refusal words:** `gtd_create_project`, `gtd_create_project_in_area`, `gtd_create_project_note` and `gtd_prefix_project_emoji`.
  - **2026-12-11:** closed in [066](066-gtd-stopping-answers-and-time-limits.md#faults-closed).
- **`readThreadSuggestion` and its tool answer null during shutdown**, as if there were no suggestion.
  - **2026-12-11:** closed in [066](066-gtd-stopping-answers-and-time-limits.md#faults-closed).
- **Inbox Zero never reads the outcome after a request method throws.** During shutdown, `requestProjectCreation`, `addAction` and `changeAction` throw "GTD cancelled." Inbox Zero (`review-execution.ts`, `deliverGtd`) retries three times at once with the same request ID. Then a durable review delivers again later with the same ID, and any other review stops and marks the item for the owner ("GTD did not confirm receipt of the request."). It never reads `mutationOutcome` to learn whether the request was accepted. The reload rule "no Inbox Zero review in progress" is what keeps the owner from seeing this.
- **An undo whose restore is not confirmed answers `unavailable`, and its token is spent.** If the restore comes back pending, needing attention, unchanged or changed, the person is told the undo is unavailable. On a list Obsidian owned, the restore might still have landed.
  - **2026-12-12:** reachable and kept, with its test re-driven by the states a GTD-owned list returns; the restore tool's stopping words corrected in [067](067-gtd-wrong-answers-and-dead-branches.md#wrong-answers-corrected).
- **An open undo window never holds the ownership import.** The import's ownership evidence compares the note's path with the undo window's owner, which is a GTD ID, so the two never match.
  - **2026-12-12:** removed in [067](067-gtd-wrong-answers-and-dead-branches.md#dead-branches-removed).

## Follow-up: remove what only an Obsidian-owned list can reach

These branches can be reached only by replaying a request ID recorded while Obsidian owned the list, because GTD answers a replay with the state it recorded then. All are kept, pinned at the operation level in `test/operation-pins.test.ts`, and become their own task:

- `application/action-operations.ts`:
  - `change`: an `applied` state answers `saved_locally_pending_sync`, and `pending` or `needs_attention` answers `uncertain` (2 lines).
  - `startThread`: the `uncertain` branch with the warning "Thread started. Check Obsidian receipt … to confirm the action status." (4 lines), and one term of the success condition.
  - The list-state type: 3 members.
- `application/plugin-requests.ts`, `deliver`:
  - a `pending` state retries (1 line), and an `applied` one counts as applied (1 term);
  - a request prepared under Obsidian ownership, scoped to a production generation, or whose adding request belongs to another generation needs attention (3 lines).
- `server/actions.ts`, the panel's change wording: 1 term.
- `core/action-tools.ts`: the CLI words "Action saved locally in Obsidian." and "Save unconfirmed. Inspect its receipt before trying again." (2 lines), and one term each in the thread-link hint and the exit code.
- `note-actions.tsx`: the panel's `uncertain` branch (4 lines), the unconfirmed-save state with its alert, operation ID and "Reload actions" button (about 6 lines plus 4 terms), and one success term.
- `contract.ts`: `saved_locally_pending_sync` and `uncertain` in the `changeNoteAction` and `changeAreaAction` output schemas. No other plugin reads these schemas: GTD's panel is their only caller. Agents see the same values in the Action tools' answers. Inbox Zero reads none of them.
- `changeAreaAction` and `readAreaActions`, entry points nothing calls.

**Done** in [050](050-gtd-remove-obsidian-owned-list-code.md), except two items this inventory got wrong, which a front door still reaches and which stay:
- the delivery's check that an adding request belongs to the list's generation. A change naming an addition applied before GTD's store has no record of it reaches the check, and without it delivery would edit an Action by its words;
- the panel's unconfirmed-save state, its alert, operation ID and "Reload actions" button. A lost reply sets them; only the `uncertain` branch and the success term were dead.

## Review

An independent read-only review compared the code before and after, line by line. It found no change to an answer, refusal, log line, transaction boundary or order of effects. It also found no request that could now be applied twice, lost, or reported applied before the store committed it. It confirmed that every method passed without its object is a closure, and that both late-bound ports are bound before any door or schedule can call them.

- **Fixed:** the wiring restated the Areas readiness check inline. It now reads `readiness()`, with the same answer.
- **Pins added:**
  - through the doors, an Area completion's undo through `changeNoteAction`, which passes on the code before the move;
  - at the operation level, because no door reaches these on GTD's own lists: the thread-start warnings; an undo that is not confirmed; a conversion GTD had already made (an undo but no emoji prefix); the cap of 128 undo windows, oldest out first; deliveries prepared under Obsidian ownership or for another generation; and the import's ownership evidence.
- **Recorded as known faults:** the two undo faults above.
- **Kept by decision:** the per-door completion undo and the list hold, differences 1 to 3.

## Inbox Zero's correspondence rehearsal

Inbox Zero's iCloud sync rehearsal "approved project correspondence" fails, with its three cases (ordinary scan, idle, changed before write), before and after this slice. It was found here and investigated in disposable copies, with nothing edited:

- **First failing commit:** `7d203f13`, which moved each Project's email conversations into GTD ([041](041-gtd-project-conversations-read-gtd-data.md)). The rehearsal passes at its parent and at `aee0d412`, which ported it to the GTD catalog.
- **What it asserts:**
  - an approved conversation link is saved through Obsidian's `addSectionLink` under the review's operation ID, with Obsidian's save receipt for that ID;
  - a note edited in Obsidian just before that save refuses it as changed;
  - then that Inbox Zero reads the link back, archives the mail and finishes the review.
- **Why it fails:** since 041, GTD saves the conversation in its own store and projects the note afterwards. No `addSectionLink` save, Obsidian receipt or refusal for a concurrent edit carries the review's operation ID. The fixture makes its concurrent edit inside the `addSectionLink` hook, which is no longer called, so the "changed before write" case never sets up its edit.
- **What the owner gets:** in a copy with only those Obsidian write-path assertions relaxed, the ordinary-scan and idle cases pass. GTD answers `added`, the note gains the link, the review finishes Done, the mail is archived, nothing is inspected and no name appears in the logs.

So the failure is in the rehearsal's expectations and setup, not in what GTD or Inbox Zero does for the owner. Porting the rehearsal is its own task.

**Done** in [049](049-inbox-zero-correspondence-rehearsal.md): the rehearsal asserts GTD's own write path and passes in all three cases.

## Rendered review

The default run of the rendered review was run in a disposable BB with synthetic data, at 1280 and 390 px, on the build before the slice and the build after. It covers every mode except `flow-history` and `person-avatar`, and so every mode that shows an Action added, changed, completed, converted to a Project or started as a thread: `project-actions`, `project-actions-list`, `area-actions`, `action-contexts` and `browser-flow`. Both builds passed all 54 checks.

The panel's source did not change. Its bundle differs from the build before only in the names of unused bindings and one pair of statements joined with a comma, after `domain/errors.ts` moved out of `core/model.ts`. The 105 images that differ between builds differ in capture timing, toast animation, operation IDs and BB's own chrome. The Action screens were inspected and show the same content. `native-refresh` needs Obsidian Desktop and was not run.

## Go-live

The slice went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data.

**Before the reload:**
- A database backup and checksums of the Areas, Projects, People and Contexts folders were taken.
- No Inbox Zero review was in progress, no request was queued or in delivery, and GTD had written nothing for over an hour.
- The build before and the final build were tried on fresh copies of the live database and vault through one full audit rotation. Both kept the same owners, lists, counts, holds and conversations, and neither changed a vault file or attempted a write. They differed in one timing figure and, in one run, in one extra startup pass of the people check, which earlier slices also saw vary with timing. A first pair of trials was set aside because the trial's access fingerprint no longer matched the test installation, which had moved in 047; the trial now fails if that happens.
- Every Project, Area and person page, 321 in all, was captured as counts and section states.
- The loaded build is byte for byte the build that was compared and tried.

**After the reload, reads only:**
- All 321 pages were identical, and so were the in-step read, the job checks and the audit rotation.
- Every minute and five-minute job ran after the reload with the same coverage, and none was overdue. The hourly history job ran at its next hour. The one-time imports job does not run once the imports are done, as before.
- A session started after the reload received the same 47 GTD tools in the same order.
- No vault file changed, and no warning appeared.
- No Action was added or changed through GTD between the reload and the last check, so there is no delivery to report.
