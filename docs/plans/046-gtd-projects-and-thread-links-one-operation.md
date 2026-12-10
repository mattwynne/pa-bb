# 046 — Projects and thread links: one operation, two front doors

**Status** · Delivered and running on local-path BB. Follows [045](045-gtd-server-taken-apart.md).

For every user operation on a Project or a thread's GTD link there is now one operation function. Its RPC method and its agent tool each parse, call that function and format the answer. Any difference between them is in the format step alone. One deliberate change follows from this: an agent that marks a Project Done now gets what the panel's Done gives, so the Project's linked threads are archived. The agent's Done leaves the calling thread open, and any thread whose archive would stop a running turn. The rule is set out in [ADR 0014](../adrs/0014-one-operation-every-front-door.md).

## Why

[045](045-gtd-server-taken-apart.md#handlers-today) left the `changeProject` RPC and `readThreadLinks` holding 24 lines of logic each. It also left the panel and the agent tool for the same operation free to drift, and some pairs had already drifted. The panel's Done archived a Project's linked threads; the tool's Done did not. The tool waited for write admission before it refused for shutdown or the import; the panel refused first.

## The answer tests, first

Before any code moved, three test files pinned every answer of these front doors, through the doors BB registers, on synthetic data. They cover success, each refusal, the exact words, the shape of the answer and the log line:

- `test/project-doors.test.ts`: changing, deferring and creating Projects; the emoji prefix; the inventory reads; the Area tools; the answers before the import and while the first import runs.
- `test/project-done.test.ts`: what Done does to linked threads.
- `test/thread-doors.test.ts`: reading links; linking; reading and deciding suggestions; starting Project and Area threads and the relationship review.

`test/doors.ts` provides a synthetic BB thread host. It lists, links and spawns threads, and archives each thread with everything BB archives with it: children, lifecycle dependents and hidden forks. The tests were committed passing on the code before the slice. Since then they have changed only for the deliberate changes listed below, and to add the pins the review asked for. The added pins pass on the code before the move. The existing suite passed throughout with no expectation changed.

## Handlers before and after

| Front door | Before | After |
| --- | --- | --- |
| `changeProject` RPC | Branched to rename, status or Area filing, archived linked threads when done, worded the panel's answers (24 lines inline) | Parses the change, calls `projects.change`, words the answer |
| `gtd_change_project` | Its own path through a shared change helper; no thread archive | Parses, calls `projects.change` with the calling thread, formats the counts |
| `gtd_defer_project` | Inline lookup and write | Calls `projects.defer`, keeps its `deferred` answer |
| `createProject` RPC, `gtd_create_project`, `gtd_create_project_in_area` | Two code paths, one for each form | One call to `projects.create`; the tools add the operation ID they used |
| `gtd_create_project_note`, `gtd_prefix_project_emoji` | Inline | `projects.createFromNote`, `projects.prefix` |
| `gtd_rename_area` | Inline readiness check, lookup and write | `areas.rename` |
| `gtd_browse_area_targets` | Through the shared change helper | `answerTool` with the same refusal and log line |
| `readThreadLinks` RPC | 24 lines inline | `threadLinks.read` |
| `associate` RPC, `gtd_link_thread` | Shared serialisation, inline | `threadLinks.associate` |
| Suggestion read and decide, both doors | Inline | `threadLinks.readSuggestion`, `threadLinks.decideSuggestion` |
| `newThread`, `newAreaThread`, `gtd_create_project_thread`, relationship review, both doors | Each wrapped its own write admission | One write-admitted `start` over `core/threads.ts` |
| `gtd_read_in_step`, `gtd_resolve_detail_link` | Hand-written registration | `answerTool`, same answers and refusals |

The operations are in `application/project-operations.ts` (`projectOperations` and `areaOperations`) and `application/thread-links.ts` (`threadLinkOperations`). The ports each one needs are declared beside it. The layering test keeps `node:`, zod and `core/` imports out of them, so BB calls stay in `core/` and come in through ports: the thread archive in `archiveConversations`, thread metadata in `readThreadMetadata`, thread starts in `core/threads.ts`. The inventory reads (`list`, `listAreas`, `browseInventory` and the detail lookup) read the adapters, so they stay closures in their server module. Both doors call each of them.

Each handler in `server/projects.ts`, `server/threads.ts` and `server/inventory.ts` was read against this rule, one by one. Each Projects, Areas and Threads handler parses, calls one function and formats its answer, with these exceptions:

- `inventoryRevision` (`inventory.ts`) still computes the catalog revision inline. It sums the revisions of every subject, so it is not a Projects handler alone.
- `startActionThread` (`threads.ts`) waits for the Actions slice, as agreed. `createProjectFromAction` takes the emoji prefix from the new operations and is otherwise untouched.
- `gtd_decide_thread_suggestion` keeps a hand-written registration, because its answer is plain words and `answerTool` answers JSON. It parses, calls `threadLinks.decideSuggestion` and words the decision.

## Deliberate changes

Each was pinned by a test before it was made:

1. **No door waits for the first import: each answers blocked.** This is one rule, in two parts:
   - `gtd_change_project` refuses before write admission, as the panel does. During shutdown or before the import, the tool now refuses at once instead of waiting for write admission.
   - Every create door refuses at once before the import. This was already true of the panel's form without an Area ID. The panel's form with an Area ID and the two create tools used to wait for write admission. During the first import that meant waiting for it to finish and then creating the Project; otherwise they refused afterwards. All create doors now share one path, which checks before write admission. After the import nothing changes.

   Both are pinned in "while the first import runs, the panel and the tools are refused at once".
2. **An agent's Done archives the Project's linked threads.** `gtd_change_project` with status done passes the calling thread to `projects.change`. The operation archives the threads linked to the Project under its ID or an earlier path, as the panel's Done does, but leaves these open:
   - the calling thread, and any linked thread whose archive would reach it: its parent, lifecycle owner or hidden-fork source, at any depth;
   - any linked thread whose archive would reach a thread whose turn is running, queued, starting or stopping: any status but idle or error.

   The answer adds:
   - `threadsArchived`: every thread BB reports archived, cascades included;
   - `threadsLeftRunning`: linked threads left open only for another thread's turn;
   - `callerThreadLeftOpen`: whether any linked thread was left open for the caller. A thread left open for both reasons counts only here.

   Threads linked to another Project are archived when they sit under a thread linked to this one, as with the panel's Done: BB archives a thread with everything under it. A replayed request answers what it did the first time, so threads are archived only if the Project is Done when the operation checks. If BB answers an already archived thread again, it is still counted once.

   If the archive fails, the answer has `threadArchive: 'unconfirmed'` and the panel's log line `GTD project_done thread_archive_unconfirmed`. The Project stays Done. The final check, that no linked thread is still open, ignores the threads left open on purpose. The panel passes no calling thread and behaves exactly as before.

   Pinned in `test/project-done.test.ts`:
   - a Done on a Project that is already Done archives what is left;
   - a change of name, Area or another status archives nothing;
   - so does a Done that answers not found, conflict or blocked, and a status that answers invalid;
   - a caller under a linked thread, by each of the three links, keeps that thread open;
   - a visible fork does not;
   - running, queued, starting and stopping turns are counted, and so is a turn under a linked thread;
   - a thread left open for both reasons is counted once;
   - a replayed Done on a Project reopened since archives nothing;
   - a linked thread under another linked thread is counted once.

   This replaced the earlier test "an agent's Done archives no thread", the only step-3 edit to the answer tests.
3. **The tool description gains one sentence:** "Status done also archives the Project's linked threads, except any whose archive would stop the calling thread or another running turn."

The other differences between doors that [045](045-gtd-server-taken-apart.md#front-doors-that-differ-today) listed for these subjects are format only, and are kept:

- `associate` answers null to the panel and the thread link to the tool.
- The create tools generate and answer an operation ID.
- The relationship review applies from the panel, but from the tool only when asked.
- The two list doors use different cursor owners.

## What stayed the same

Compared with the build before the slice, by capturing every registration in a fake host:

- The agent tools: names, parameter schemas, presentation and order are identical, and so are their descriptions apart from the one sentence above.
- The RPC methods and contract, the CLI, schedules, services, mention providers, settings and the agent configuration are identical.
- The startup trace is identical, with handlers compared as a set.
- The offline classification table is identical: 103 entries, plus 17 CLI rows.

## Size

Non-test GTD source is 14,412 lines, against the 14,341 at the slice's base (+71):

- **New behaviour, the agent's Done: +25.** This is the keep rule in `archiveConversations`, the open threads the listing returns, the check that a replayed Done is still Done, and the tool's answer.
- **Port declarations and wiring: +43.** `ProjectPorts` and `ThreadLinkPorts` take 29 lines, and the objects in `server/` that supply them take 14.
- **Everything else: +3.** These are the review fixes outside the Done: the shared check that refuses creation before the import (change 1), with its comment, and a comment on when the thread-link read checks the import. The lines that left the handlers and the shared change helper equal the lines of the operations that replaced them.

The handler modules went from 283 to 146 lines (`server/projects.ts`), from 228 to 138 (`server/threads.ts`) and from 208 to 197 (`server/inventory.ts`). The logic that left them is in `application/` (`project-operations.ts` 163 lines, `thread-links.ts` 100), where the layering test covers it. The slice's 14,341 budget assumed more duplication between the doors than there was. It was withdrawn rather than met by packing lines.

## Handlers today

Handlers holding logic other than parse, call one operation, format. This updates [045's table](045-gtd-server-taken-apart.md#handlers-today):

| Subject | RPC | Tools | Module |
| --- | --- | --- | --- |
| People | 11 of 11 | 2 of 8 | `people.ts` |
| Projects and Areas | `inventoryRevision`, which spans every subject | none | `projects.ts`, `inventory.ts` |
| Actions | 7 of 10 | 3 of 4 workflow tools | `actions.ts`, `threads.ts` |
| Plugin requests | 4 of 5 | — | `actions.ts` |
| Mail | 6 of 9 | — | `correspondence.ts` |
| Threads | `startActionThread`, which waits for the Actions slice | none | `threads.ts` |
| CLI | 5 commands | | `cli.ts` |

## Known gaps

- **Both Done doors archive everything under a linked thread.** Archiving a thread in BB archives what is under it, even threads linked to another Project. This is BB's rule. The agent's Done keeps it too, apart from its two keep rules.
- **A nested linked thread is asked for again.** When a linked thread sits under another linked thread, both doors ask BB to archive it after its parent's archive has already taken it. The panel always did this. The count is per thread, so the answer is right either way.
- **A turn that starts between the read and the archive is stopped.** The agent's Done decides what is running from the thread listing it reads before archiving. A turn that starts in between is stopped by BB's archive, after its 30-second undo grace.
- **`newAreaThread` has no agent tool.** It is on the list as its own task.
- **Shutdown is not exercised.** Change 1 also applies while GTD shuts down. The tests reach the same refusal with an aborted call, but no door is called after shutdown begins. This and the next gap go to the Actions slice, which touches the same admission code.
- **The order of link changes on one thread is not pinned.** This includes an explicit change overtaking an automatic one. It moved unchanged into `threadLinkOperations`.
- **Browsing Area targets is admitted differently by its tool and the CLI.** The tool refuses during shutdown; the CLI's `area-targets` command does not. It was so before, and the CLI is a later slice.

## Review

An independent read-only review covered every changed answer, refusal, log line, transaction boundary and order of effects against the code before. It found:

- **Defect, fixed:** a replayed Done, with the `requestId` of a Done the Project has since been reopened from, answered the stored outcome and archived newly linked threads. The operation now archives only when the Project is Done when it checks. The panel sends no `requestId`.
- **Unlisted change, fixed:** the panel's create form without an Area ID came to wait for write admission before the import, and during the first import it created the Project once the import finished. Every create door now refuses at once before the import (change 1). The review also corrected the plan's earlier description of change 4, which named the wrong form. The parent accepted it as part of change 1.
- **Unlisted for the agent door, now listed:** the agent's Done archives threads linked to another Project when they sit under a linked thread.
- **Count, fixed:** a linked thread under another linked thread could be counted twice if BB answered it again; it is counted once.
- **Timing nit, fixed:** the link read checked whether GTD had imported before the links arrived instead of after; it checks after, as before the move.
- **Test gaps, closed:** links before the import, the suggestion tool's refusal and its unavailable-target log line are pinned, and pass on the code before the move. Shutdown and the order of link changes remain gaps, above.
- **Left:** the browse tool's admission check stays in its handler, because the CLI door that would share it is a later slice. A stale comment was removed.

It found nothing in these categories: a way to archive the calling thread; an archive when Done was refused or not reached, other than the replay above; a change to the panel's Done; and any other pair of doors that differs beyond formatting.

## Rendered review

The panel bundle did not change, and the rendered review stubs GTD's RPC methods in the browser. The modes that show a Project page and its Done control (`normal`, `project-status`, `project-done-return` and `create-project`) were run in a disposable BB with synthetic data, at 1280 and 390 px. The build before the slice ran twice and the build after ran three times. Every run of both builds passed every check except one run of the build after, which timed out waiting for navigation to the Areas page. Two reruns of that build passed. The 14 images that differ between builds also differ between runs of the same build, in capture timing, operation IDs and BB's own chrome. The Project and Done screens were inspected and show the same content. The `flow-person` and `mention` modes fail in the harness, as recorded in [045](045-gtd-server-taken-apart.md#rendered-review), and were not rerun.

## Go-live

The slice went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data.

**Before the reload:**
- A database backup and checksums of the Areas, Projects, People and Contexts folders were taken.
- No Inbox Zero review was in progress, and GTD had written nothing for over two hours.
- The build before and the build after were tried on fresh copies of the live database and vault through one full audit rotation. Both kept the same owners, lists and conversations, and neither changed a vault file or attempted a write. They differed in one timing figure and in one extra startup pass of the people check, which both builds' runs showed varying with timing.
- Every Project, Area and person page, 321 in all, was captured as counts and section states.
- The loaded build is byte for byte the build that was compared.

**After the reload, reads only:**
- All 321 pages were identical, and the in-step read was the same.
- Every minute job ran after the reload with the same coverage, and none was overdue. The hourly history job ran at its next hour. The one-time imports job does not run once the imports are done, as before.
- A session started after the reload received the same 46 GTD tools in the same order. The `gtd_change_project` description, with its new sentence, was the only change.
- No vault file changed, and no new warning appeared.
