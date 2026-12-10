# 046 — Projects and thread links: one operation, two front doors

**Status** · Implemented; review and go-live pending. Follows [045](045-gtd-server-taken-apart.md).

For every user operation on a Project or a thread's GTD link there is now one operation function. Its RPC method and its agent tool each parse, call that function and format the answer. Any difference between them is in the format step alone. One deliberate change follows from this: an agent that marks a Project Done now gets what the panel's Done gives, so the Project's linked threads are archived. The agent's Done leaves the calling thread open, and any thread whose archive would stop a running turn. The rule is set out in [ADR 0014](../adrs/0014-one-operation-every-front-door.md).

## Why

[045](045-gtd-server-taken-apart.md#handlers-today) left the `changeProject` RPC and `readThreadLinks` holding 24 lines of logic each. It also left the panel and the agent tool for the same operation free to drift, and some pairs had already drifted. The panel's Done archived a Project's linked threads; the tool's Done did not. The tool waited for write admission before it refused for shutdown or the import; the panel refused first.

## The answer tests, first

Before any code moved, three test files pinned every answer of these front doors, through the doors BB registers, on synthetic data. They cover success, each refusal, the exact words, the shape of the answer and the log line:

- `test/project-doors.test.ts`: changing, deferring and creating Projects; the emoji prefix; the inventory reads; the Area tools; the answers before the import and while the first import runs.
- `test/project-done.test.ts`: what Done does to linked threads.
- `test/thread-doors.test.ts`: reading links; linking; reading and deciding suggestions; starting Project and Area threads and the relationship review.

`test/doors.ts` provides a synthetic BB thread host. It lists, links and spawns threads, and archives each thread with everything BB archives with it: children, lifecycle dependents and hidden forks. The tests were committed passing on the code before the slice. Since then only the step-3 edits listed below have changed them. The existing suite passed throughout with no expectation changed.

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

1. **`gtd_change_project` refuses before write admission, as the panel does.** During shutdown or before the import, the tool now refuses at once instead of waiting for write admission. Pinned in "while the first import runs, the panel and the tool are both refused at once".
2. **An agent's Done archives the Project's linked threads.** `gtd_change_project` with status done passes the calling thread to `projects.change`. The operation archives the threads linked to the Project under its ID or an earlier path, as the panel's Done does, but leaves these open:
   - the calling thread, and any linked thread whose archive would reach it: its parent, lifecycle owner or hidden-fork source, at any depth;
   - any linked thread whose archive would reach a thread whose turn is running, queued, starting or stopping: any status but idle or error.

   The answer adds:
   - `threadsArchived`: every thread BB reports archived, cascades included;
   - `threadsLeftRunning`: linked threads left open only for another thread's turn;
   - `callerThreadLeftOpen`: whether any linked thread was left open for the caller. A thread left open for both reasons counts only here.

   If the archive fails, the answer has `threadArchive: 'unconfirmed'` and the panel's log line `GTD project_done thread_archive_unconfirmed`. The Project stays Done. The final check, that no linked thread is still open, ignores the threads left open on purpose. The panel passes no calling thread and behaves exactly as before.

   Pinned in `test/project-done.test.ts`:
   - a Done on a Project that is already Done archives what is left;
   - a change of name, Area or another status archives nothing;
   - so does a Done that answers not found, conflict or blocked, and a status that answers invalid;
   - a caller under a linked thread, by each of the three links, keeps that thread open;
   - a visible fork does not;
   - running, queued, starting and stopping turns are counted, and so is a turn under a linked thread;
   - a thread left open for both reasons is counted once.

   This replaced the earlier test "an agent's Done archives no thread", the only step-3 edit to the answer tests.
3. **The tool description gains one sentence:** "Status done also archives the Project's linked threads, except the calling thread and any thread running a turn."
4. **`createProject` with an Area during shutdown raises *cancelled* instead of answering blocked.** The two forms now share one path. The panel's create dialog shows words in both cases: "GTD could not confirm the save. Retry this same request." where it showed "GTD could not save the project. Refresh the project list and try again." This needs GTD to be both not imported and shutting down, and no test pins it.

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

Non-test GTD source is 14,407 lines, against the 14,341 at the slice's base (+66):

- **New behaviour, the agent's Done: +23.** This is the keep rule in `archiveConversations`, the open threads the listing returns, and the tool's answer.
- **Port declarations and wiring: +43.** `ProjectPorts` and `ThreadLinkPorts` take 29 lines, and the objects in `server/` that supply them take 14.
- **Everything else: 0.** The lines that left the handlers and the shared change helper equal the lines of the operations that replaced them.

The handler modules went from 283 to 146 lines (`server/projects.ts`), from 228 to 138 (`server/threads.ts`) and from 208 to 197 (`server/inventory.ts`). The logic that left them is in `application/` (`project-operations.ts` 159 lines, `thread-links.ts` 98), where the layering test covers it. The slice's 14,341 budget assumed more duplication between the doors than there was. It was withdrawn rather than met by packing lines.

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

- **The panel's Done archives everything under a linked thread.** Archiving a thread in BB archives what is under it, even threads linked to another Project; this is BB's rule, and the panel keeps it.
- **A turn that starts between the read and the archive is stopped.** The agent's Done decides what is running from the thread listing it reads before archiving. A turn that starts in between is stopped by BB's archive, after its 30-second undo grace.
- **`newAreaThread` has no agent tool.** It is on the list as its own task.
- **One case of change 4 is not pinned.** The create-in-Area answer during shutdown before the import has no test.
