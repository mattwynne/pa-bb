# 055 — GTD keeps its own record of which BB thread belongs to which Project or Area

**Status** · Delivered and running on local-path BB: 17a, then 17b (the pages). Follows [053](053-gtd-cli-and-last-handlers-one-operation.md). Decision: [ADR 0015](../adrs/0015-gtd-owns-its-conversation-links.md).

A Project's or Area's conversations are of two kinds: email correspondence and BB threads. GTD already kept its own record of the email. It now keeps its own record of the threads too: which BB thread belongs to which Project or Area, with a display copy of each thread (title, archived, created, last refreshed). GTD follows BB by events, with a bounded scheduled refresh by ID as the backstop. Reads never ask BB.

The record was built for loose coupling, not for speed. BB's thread walk was measured first and was cheap (below). The reason for the change is that GTD's view of its own Projects should not depend on querying another domain at the moment it is needed.

The slice is delivered in two reloads:

- **17a** — the record with its display copy, the one-time import, the events, the scheduled check and the readers (Done, the creation retry, `readThreadLinks`, the suggestion check), all on the record. No page changed.
- **17b** — the Project and Area pages list their threads from the record, archived ones included, through one RPC method and one read tool. `gtd_link_thread` links to an Area as well as a Project.

## Where links lived before

A link lived in one place: the `project` or `area` key of GTD's plugin metadata on the BB thread. To find "the threads of this Project", GTD walked every thread in BB, open then archived, 100 at a time, with one metadata call per page. Done walked once to choose what to archive and once more to check. The creation retry walked to find a thread GTD started whose reply was lost. The page took BB's sidebar thread list and asked GTD for each thread's link, so it could show archived threads only from the pages of BB's archive it had loaded.

## What the walk cost

Measured on the owner's BB with reads only, three times:

- 1,576 threads: 221 open and 1,355 archived. One walk is 19 list calls and 17 metadata calls.
- One walk took 0.26 s, 0.19 s and 0.18 s, about 0.12 s per 1,000 threads. It cost Done about half a second.
- 68 links: 48 to Projects (18 on open threads, 30 on archived) and 20 to Areas (3 open, 17 archived). Five Area links point at an ID GTD does not have. Of the 63 known links, 62 hold an earlier note path rather than the GTD ID.
- BB answers `threads.list` with `threadIds` (at most 200) in about 17 ms, archived threads included.

## The record

`gtd_thread_links` in GTD's database, in `adapters/thread-link-sqlite.ts`: one row per thread and kind (Project or Area), with the link's source and GTD ID or reference, and the thread's title, archived state, creation time and when GTD last refreshed it. It is separate from the correspondence tables; the two are named as two kinds of a Project's conversations. Two small tables sit beside it: the threads whose BB copy last failed, and the import's mark.

The operations are in `application/thread-links.ts`; BB is reached through one port, `ThreadBb`, in `core/thread-references.ts`.

### The import

The seventh import, after the six from Obsidian and the Areas. In one transaction it records every GTD link BB holds, exactly as BB holds it (by path or ID, to a target GTD has or not), with each thread's title and archived state. Unknown targets are kept and counted; on the owner's data five are expected. A thread whose last link change GTD could not copy to BB keeps GTD's record. A walk with a warning (the listing changing, the size limit, a link GTD cannot read) leaves the import unmarked, and the next scheduled pass tries again. This is the last use of the full walk.

Until the import is done, a read of a thread's links refuses with "GTD has not recorded its thread links yet.", Done answers that the archive is unconfirmed and archives nothing, and suggestions wait. None of these walk BB instead. The creation retry does not depend on the import: it answers from GTD's request row or the bounded lookup below.

### Following BB

- **Events.** `thread.archived`, `thread.unarchived` and `thread.idle` refresh a recorded thread's copy; `thread.deleted` removes its rows. BB has no rename event: a title set by BB's naming shows at idle, and any other change at the next pass. An event for a thread GTD does not record writes nothing and asks BB nothing.
- **The scheduled pass** (job `thread_links`, every minute) reads at most 200 recorded threads by ID, least recently refreshed first. A thread BB no longer lists is removed only if BB says it was deleted; otherwise it keeps its copy and goes to the back of the queue. The pass writes only GTD's database and never lists BB's threads in full.
- **Thread starts.** The request row is written before spawning. The link and the display copy are recorded in the transaction that confirms the request. If BB's reply is lost, BB's `thread.created` event for a thread GTD started is matched by the request ID in its metadata, while a request from the last day is unconfirmed. If GTD missed that event too, the next pass looks among the threads GTD itself started since the request (BB's `originPluginId` filter, from a minute before the request, at most 2,000 threads), not the full walk. A start is recorded once per request, under the thread's lock, and only while GTD records no link for the thread, so a change made since is never undone. The caller's retry then answers the thread from GTD's request row, without asking BB.

### Link commands

Manual link, unlink, the automatic link and accepting a suggestion commit to GTD first, and that is the answer the caller gets. Before committing, GTD checks that BB has the thread, by ID, and refuses in today's words if not. After the commit GTD writes the link into the thread's BB metadata as before, best effort: a failure is the log line `GTD thread_link_copy unconfirmed` and a count in status. No background job writes to the owner's threads to repair it.

**Going back.** The build before reads links only from BB's metadata. Going back to it would lose every link change whose copy failed; `catalog status` counts them as `threadLinks.copyFailures`. The metadata copy can be dropped once no build reads it.

### Readers

- **Done** takes its candidates from the record and reads their current state from BB by ID. Before each archive, inside a per-thread lock shared with link commands, it checks the thread is still linked in the record and reads its state from BB by ID. The final check re-reads the record's threads by ID.
- **The keep rule** is unchanged: an agent's Done never archives its own thread, or a linked thread whose archive would reach a thread mid-turn (running, queued, starting or stopping), including hidden workflow workers owned by it. To see what an archive would reach it keeps today's listing of BB's open threads, hidden included. That listing is the one remaining `threads.list` without `threadIds` outside the import and the lost-start lookup. The review found two gaps in it, now closed:
  - BB lists by offset, so a thread leaving the open threads during the listing can move a later thread onto a page already read. The listing now reads every thread it listed by ID once it ends, and lists again (up to three times) if any left. A linked thread that was open when Done read it but is not in the complete listing was archived or deleted in between; Done leaves it alone and does not count it as left running.
  - Inside the per-thread lock, just before archiving, Done reads again by ID every thread the archive would reach, and leaves the thread open if a turn has started in any of them since the listing.
- **The panel's Done** keeps nothing open, as before; it archives a thread mid-turn if the owner marks its Project Done in the panel. Unchanged by this slice.
- **The creation retry** reads GTD's request row; failing that, the lost-start lookup above.
- **`readThreadLinks`** and the suggestion's "already linked?" check read the record.

### Status

`catalog status` gains `threadLinkImport` (`waiting` with a reason, or `imported`) and a `threadLinks` block: `project`, `area`, `threads`, `archived`, `unknownTargets`, `copyFailures` and the last pass (`refreshed`, `changed`, `gone`, `startsFound`). The `thread_links` job is in the jobs table, the in-step read's jobs and the overdue words ("refreshing GTD's copy of its linked BB threads"). The import count is seven.

## Intended changes to pinned answers

The tests written first ([`test/linked-threads.test.ts`](../../plugins/gtd/test/linked-threads.test.ts) and the pins from [046](046-gtd-projects-and-thread-links-one-operation.md)) were kept. These answers change on purpose:

1. A link change whose BB metadata write fails now succeeds (the panel's link, `gtd_link_thread`, the link-order and the automatic link), and logs `GTD thread_link_copy unconfirmed` instead of the association being unconfirmed.
2. A link to a thread BB does not have is refused, in today's words.
3. `readThreadLinks` refuses before the import. A link in BB's metadata that GTD cannot read is no longer shown raw; it keeps the import waiting.
4. Before the import, Done is unconfirmed and archives nothing.
5. The retry finds a lost thread even when it was linked to another Project since.
6. Done skips a thread deleted or archived before its per-thread check, so the window in which Done can answer partial is narrower.
7. Done archives newest first, as BB lists open threads.
8. `catalog status` and the in-step read gain the job, `threadLinkImport` and `threadLinks`.
9. Suggestions wait for the import.
10. An agent's Done makes one or two more reads by ID: after its open listing, and of what each archive would reach just before it. It leaves open a linked thread whose turn started after the listing.

## The tests

- [`test/thread-record.test.ts`](../../plugins/gtd/test/thread-record.test.ts): what the import records, its counts and log line, threads with failed copies kept, a link change before the import kept by it; each event; the pass refreshing title, archived and deleted by ID, a thread missing from the listing but not deleted kept, the 200 bound and its order; a start recorded on confirmation, from BB's creation event, and by the pass after a missed event, with the retry answering it.
- [`test/linked-threads.test.ts`](../../plugins/gtd/test/linked-threads.test.ts): Done and the retry from the record, with every BB thread call pinned, and none listing BB's threads without `threadIds` other than the agent's open listing and the lost-start lookup.
- [`test/project-done.test.ts`](../../plugins/gtd/test/project-done.test.ts): the keep rule, including hidden workers queued or stopping under a linked thread.
- The review's gaps: a listing shifted by an archive mid-listing, and a turn started after the listing, in a linked thread and in its child. Both tests fail on the code before the fix. A start recorded by the pass, then unlinked with its copy failing, is not brought back by the caller's retry.

Unit tests 299, specs 238 and 73 scenarios, UI tests 35, typecheck clean.

## Verification

- **Registrations.** Captured in a fake host, the agent tools, RPC methods, CLI and its help, schedules, services, mention providers, settings and the offline classification are the same as the build before. The only difference is five thread event handlers, for `thread.created`, `thread.idle`, `thread.archived`, `thread.deleted` and `thread.unarchived`.
- **Rendered review.** The review script, run in a disposable BB with synthetic data, renders and checks every page at desktop and phone widths and by keyboard. The first 17a build passed the full run, with the same 211 evidence files as the build before. The full run on the final build did not complete: two other workers' browser runs on the same host used up its memory, and four attempts each stopped at a different step, none involving threads. Between them they passed every page check up to the Project actions list at phone width. Nothing between the two builds touches a page, panel, style or contract file. The orchestrating thread accepted go-live on that difference and on a comparison of the owner's real pages before and after the reload, which had to match exactly. After go-live, with no other browser run on the host and memory pressure low, the full run on the final build passed, with the same 211 evidence files.
- **Inbox Zero.** Its typecheck, tests (158, 152 passing, 6 skipped) and iCloud sync rehearsal (12, 9 passing, 3 skipped) give the same counts against the build before and this one. The rehearsal ran in a disposable job with a short temporary folder, because the sync socket path is too long under the job's own folder.
- **Live.** 17a went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. Before it, GTD's database was backed up and the vault folders checksummed. On the owner's data the import logged 69 links on 69 threads with 5 unknown targets and none kept; status counts 49 Project links (32 on archived threads), 20 Area links (17 archived) and no copy failures. The first scheduled pass refreshed all 69 threads by ID in 12 ms, changing none. Every minute job ran after the reload, none was overdue, and no warning appeared.
- **The owner's pages, before and after the reload.** 316 of 322 pages were identical. Six differed, each for a reason outside the build, checked by the orchestrating thread before it confirmed go-live:
  - Four Projects: the same actions, but a "held: unavailable" marker had gone. GTD had set those holds during the host's memory stall before the reload, when Obsidian's scan timed out; the reload cleared them, and no hold code is in this slice.
  - One person: the note was edited through Obsidian by another thread 23 seconds before the reload, the only vault file changed since the backup. GTD only copied it.
  - One Project: one action moved from to-do to done, by the owner during the reload. The change was written to its note nine minutes later, after which GTD and Obsidian agreed.

## Review

An independent read-only review checked the code against the requirements and ran the tests. It confirmed that reads never ask BB, that link commands commit first and copy to BB best effort, that starts, the pass and the import follow the plan, that nothing logs titles or names, and that `application/` keeps its layering. It found:

- **The keep rule's two gaps, fixed** (see [Readers](#readers)). The skipped-page gap was new in this slice: before, a thread the walk skipped was not a candidate either.
- **A start could bring back a link removed since, fixed.** The retry asked BB again even after GTD recorded the start, and recording did not check whether the request was already answered.
- **An import whose transaction failed stayed "running" until a restart, fixed:** it now waits and is retried by the next pass.
- **A thread BB stopped listing without deleting it stayed first in the refresh queue, fixed.**
- **A deleted thread stayed counted in `copyFailures`, fixed.**
- **A start's metadata holding links of both kinds kept only the last, fixed;** GTD starts threads with one kind.
- **Test wording.** A comment credited the refresh with what a second import did, and the "import keeps it" test passed through the BB copy rather than `keep`. Both corrected.
- **A second look at the fix** found the skipped-page and late-turn gaps closed, no regression in recording starts (including the spawn reply racing BB's creation event), and one miscount, fixed: a thread left alone because it was archived during the listing was counted as left running.
- **Left as known gaps:**
  - An event that arrives while the import walks BB can be overwritten by the walk's older copy. The next pass corrects it.
  - A link command racing the pass's lookup of a lost start, before GTD has recorded that start, can still see the start recorded from BB's metadata. It needs a caller to change a thread GTD has not yet recorded, within the lookup's round trip.
  - The keep rule's two remaining windows, from a second look at the fix. A thread created under an idle linked thread after the listing (a new subthread that starts running) is not in what Done re-reads before the archive, and BB's archive reaches it; re-listing inside each lock would cost a full listing per thread. And one BB round trip remains between Done's last read and the archive, which GTD cannot close: BB has no conditional archive.
  - The per-thread lock is exercised in tests by changing GTD's record directly, not by a competing link command.
  - The tests' synthetic BB includes archived threads in a by-ID listing; that BB does so rests on the live measurement above.

## Size

Non-test GTD source is 15,482 lines, against 14,957 at the slice's base (+525), counted as `.ts` and `.tsx` under `plugins/gtd` outside `test/` and `features/`. Most of it is the record's operations and the BB port (`application/thread-links.ts`, `core/thread-references.ts`) and the store (`adapters/thread-link-sqlite.ts`, 88 lines).

## 17b — the pages

### What changed

- **One list per Project or Area.** The Threads section lists every thread GTD's record links to the Project or Area: open ones first, then archived, each newest first by creation. There is no "Show more archived threads": the list does not depend on which pages of BB's archive the sidebar has loaded. A thread found by the Project's ID or by an earlier path GTD holds for it is listed once.
- **The row.** A thread BB's sidebar view has in the same archived state is shown as BB shows it, with its status and thread menu. Any other is shown from GTD's copy: BB's archive glyph, the title, "Archived" when both filters are on, and the day it was created (with the year when it is not this year). It opens the thread in BB. Its accessible name is BB's, "Archived thread" and the title.
- **The filter** starts with both Active and Archived on, rather than Active only. Either can be turned off, never both.
- **States.** While GTD has not yet recorded its thread links, the section says "GTD is still recording which threads belong here." and refreshes itself when the import finishes. A failed read says "Linked threads could not load." with Retry. No threads says "No threads".
- **An Area's list** leaves out a thread also linked to a Project GTD has, which that Project's page lists, as the page did before. A thread whose Project link names a Project GTD does not have stays on the Area's page, so some page lists it.
- **`readLinkedThreads({kind, source, id})`**, a new RPC method, answers the list or `{waiting: 'thread_links'}` before the import. A link change, the import and GTD's refresh of a thread's copy mark it stale, so an open page follows them.
- **`gtd_list_linked_threads`**, a new read tool, answers the same list as `[{threadId, title, archived, createdAt}]`. Before the import it refuses with "GTD has not recorded its thread links yet."; any other failure refuses with "Linked threads could not be read." and logs `GTD linked_threads outcome=failed kind=<kind>`. It asks BB nothing.
- **`gtd_link_thread`** takes exactly one of `project` or `area`, through the same link operation. `project: null` still removes the link, Project or Area. Both or neither is refused with "Give exactly one of project or area." A caller that passes only `project` gets the same bytes back as before, pinned by a test that passed on the build before. Its description names Areas; its schema adds the optional `area`.

The page reads GTD's record and uses BB's sidebar only to choose how to draw a row; nothing about a thread is written to a note.

Hidden threads are listed like any other: the page, the read tool and the record agree. None of the owner's 70 linked threads is hidden.

### Intended changes to pinned answers

1. A Project's or Area's page shows its archived threads without asking for them, and the filter starts with both statuses on.
2. "Show more archived threads" is gone.
3. A thread BB's sidebar has not loaded is shown from GTD's copy, with its creation day, and has no thread menu.
4. An Area's page keeps a thread whose Project link names a Project GTD does not have.

### The tests

- [`test/linked-thread-list.test.ts`](../../plugins/gtd/test/linked-thread-list.test.ts): a Project's list through both doors, by its ID and an earlier path, asking BB nothing; an Area's list without threads linked to a known Project and with one linked to an unknown Project; waiting before the import and following BB's events after it; the lists marked stale by the import and by a link change; a failed read refused and logged without titles or names; linking to an Area, and the both-or-neither refusal; the byte-identical answers to a caller passing only `project`.
- [`test/app.test.tsx`](../../plugins/gtd/test/app.test.tsx): the live and copy rows, the order, the creation day, the default filter, and the waiting and failed states.
- The rendered review checks the list at desktop and phone widths and by keyboard: the order, a copy row's text and date, both filters on and each turned off, no "Show more", the waiting and failed states with Retry, and opening a copy row in BB from the keyboard.

Unit tests 308, specs 258 and 73 scenarios, UI tests 36, typecheck clean.

### Verification

- **Registrations.** Captured in a fake host against the build before, the only differences are the new tool `gtd_list_linked_threads`, the new RPC method `readLinkedThreads`, their offline classification, and `gtd_link_thread`'s description, which names Areas. Its schema adds the optional `area`.
- **Parity.** Each part of the list on the page is available to an agent: the list itself through `gtd_list_linked_threads`, and linking through `gtd_link_thread`, which can now also link to an Area. Opening a thread is navigation. The filter is a view of the same list.
- **Rendered review.** Run with no other browser run on the host and memory pressure low, the full review passed on the build before (213 evidence files) and on this build (217). The four new files are the waiting and failed states at both widths.
- **Live.** 17b went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data, after a backup of GTD's database and checksums of the vault folders. On the owner's data every Project and Area list read without error, duplicate or misorder:
  - Projects list 50 threads (18 open, 32 archived), every Project link in the record.
  - Areas list 15 (2 open, 13 archived). The other 5 recorded threads are linked to Areas GTD does not have, the 5 unknown targets the import counted, so no page lists them.
  - Every minute job ran after the reload, none overdue, and the thread pass refreshed all 70 threads by ID.
  - The one Area held for a sync conflict before the reload is held the same way after it; its standing hold was logged once, at the start, and nothing else warned.
  - No vault file changed.
- **The owner's pages, before and after the reload.** All 323 pages were identical, and so was the in-step view.

### Review

An independent read-only review checked the change against the design and ran the tests. It confirmed:

- a caller passing only `project` gets the same answers;
- the order and the single listing of a thread found by its ID and an earlier path;
- the registration and offline classification of both new names;
- that the refusals reveal nothing and nothing logs titles or names;
- that the choice between BB's row and GTD's copy follows the rule.

It found:

- **The waiting state never cleared by itself, fixed.** The import did not mark the lists stale, so a page opened before it finished kept saying GTD was still recording until something else changed. The import now marks every list and each imported thread's link stale.
- **An Area could hide a thread no page lists, fixed.** The Area's list left out any thread with a Project link, even to a Project GTD does not have. Now only a Project GTD has takes the thread.
- **A failed read left no log line, fixed:** `GTD linked_threads outcome=failed kind=<kind>`.
- **Hidden threads are now listed.** Kept, so the page, the read tool and the record agree; see above.
- **The UI test's date depended on the time zone, fixed**, and tests added for the lists being marked stale.
- **Left as is:** `gtd_link_thread`'s progress words still say "GTD project" when linking to an Area. The words are fixed per tool, and changing them would change what a caller passing only `project` sees.

### Size

Non-test GTD source is 15,667 lines, against 15,588 at 17b's base (+79), counted as before. Most of it is the list on the page (`app.tsx`) and the new read in `application/thread-links.ts` and `server/threads.ts`.
