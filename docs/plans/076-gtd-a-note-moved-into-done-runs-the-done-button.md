# 076 — GTD: a Project note moved into Done runs the Done button's Done

**Status** · Delivered and running on local-path BB since 2026-12-12.

[Plan 060](060-gtd-project-note-moved-to-another-status-folder.md) made a Project note dragged into the Done folder mark the Project Done and archive its linked BB threads, with two cautions the button does not have: a thread in the middle of a turn was left open, and a note found in Done again after the Project was reopened was held (`status_replaced`), in case it was an old copy. The owner decided both, in an example-mapping session: "The movement in Obsidian should be a signal to run the same done command through the application", and for the note back in Done, "Keep it simple, run the same done command".

## The rule

**Once GTD accepts a move into Done, it runs the page's Done:** the same operation, called the same way, so every linked thread is treated as the button treats it, running ones included.

- When a move into Done counts is unchanged: two looks at least a minute apart, the first kept in memory so the first pass after a reload archives nothing; the Project not already Done; no second note with the Project's ID (`duplicate_id`); the folder GTD last knew still there; GTD's later change wins; an unresolved sync conflict holds.
- **A note back in Done after a reopen is a move like any other.** The `status_replaced` hold, its words, its count in the held-move log line and the reopen memory behind it are removed. A reopen memory already stored is left in place, unread, until that Project's status is next written, which clears it. A hold of that kind an earlier build stored is cleared when GTD starts (its hold and held text, as [plan 075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md) did), and the note is then judged as any note in Done: the first look notices it, a look a minute later marks it Done.
- **GTD's own reopen still wins while its move of the note out of Done has not landed.** GTD records the folder it last put the note in. Until its move lands, that is still Done, so the note in Done is where GTD left it, not a move, and GTD keeps trying to move it. The record is in the database, so this holds across both looks and a reload.
- **There is no page to answer,** so the outcome is logged and recorded as before: `GTD note_fields stage=projection outcome=threads_archived archived=N` (or `unconfirmed=1`) and `… outcome=taken_in field=status to=done`, with the journal's `obsidian:` request ID.
- **The seven-day words for a move GTD replaced** now offer moving the note again, which is a later change and is taken in, for Done as for every other status: "… To make the project Done, change its status in GTD or move the note to the Done folder again." The page and `gtd_read_in_step` get them from the same function.

The agent's `gtd_change_project` is unchanged: it still leaves the calling thread, and any thread whose archive would stop it or another running turn, open. (Since [plan 077](077-gtd-an-agents-done-archives-running-threads-and-gtd-says-why.md), 12 December 2026, it leaves only the calling thread and any linked thread whose archive would reach it.)

## The cases

Done three ways over the same linked threads, in the stand-in BB (`test/done-three-ways.test.ts`):

| Linked threads | Page | Tool | Drag, before | Drag, now |
|---|---|---|---|---|
| One mid-turn, one idle | both archived | idle archived; 1 left running | idle archived; 1 left running | both archived, the page's calls exactly |
| Only running | all archived | none | none | all archived |
| Queued, starting or stopping a turn | archived | left | left | archived |
| Idle, with a child mid-turn | both archived | both left | both left | both archived |
| A turn starts after Done first read it | archived | read again, left | read again, left | archived |
| Archived elsewhere while Done runs | not archived; 3 reads | not archived; also lists BB's open threads | as the tool | as the page |
| The calling thread | — | left | — | — |
| Project already Done | still-open threads archived | the same | nothing | nothing (a move into Done needs a Project not Done) |
| BB does not answer the archive | unconfirmed at 20 s, nothing more asked | the same | the same, and within the minute's 45 s | the same, now asking first for whichever thread comes first, running or not |

**12 December 2026, [plan 077](077-gtd-an-agents-done-archives-running-threads-and-gtd-says-why.md#the-cases):** the Tool column now matches the Page column in every row except the calling thread's: running, queued, starting and stopping threads, and a thread with a child mid-turn, are archived, with no second read.

The note's folder:

| The note | Before | Now |
|---|---|---|
| Reopened in GTD, GTD's move out of Done landed, the note found in Done again | Held `status_replaced`; nothing archived | Done after two looks; threads archived |
| Dragged out of Done and back | Held | Done after two looks |
| Reopened in GTD, its move out of Done not yet landed | GTD's reopen wins; the note moved once Obsidian allows | The same, across two looks and a reload |
| Reopened, with a note in both Active and Done | `duplicate_id`; nothing taken | The same |
| A `status_replaced` hold stored before the reload | Shown and kept | Cleared at start; the first look notices, the next marks Done |
| A move into Done GTD replaced, then moved into Done again | Held | Done after two looks |

## What still protects him from an old copy

An old copy of a reopened Project's note, arriving late in Done from a device that was offline, is caught when:

- **GTD's move out of Done has not landed:** the note in Done is where GTD left it, and GTD's reopen wins.
- **It lands beside the moved note:** two notes have the Project's ID, nothing is taken from either and nothing archived.
- **It leaves Done again before GTD's second look,** a minute after the first.
- **Obsidian reports a sync conflict on it:** the take-in reads the note and holds it.

The folder-renamed guard is not among these: it holds only when the folder GTD moved the note to has itself gone, which an old copy does not cause.

It is not caught when the old copy ends up **alone in Done after GTD's move landed**: a late sync that replaces the move rather than adding a copy, the newer copy deleted, a restore from Obsidian's trash, iCloud's Recently Deleted or a backup, or an agent's move. A named case of the late sync: GTD's move is only on this machine while it waits to sync, and if the iCloud mirror fails before uploading it and is rebuilt as a fresh mirror, iCloud's copy, still in Done, comes back alone. Plan 060's known gaps lead the same way: a folder of his own renamed to a Done name such as "Completed" before GTD looks, and a sync that stops part-way. After two looks a minute apart the Project is Done and every linked thread is archived, including threads linked since the reopen and running ones. Each of these now also stops running turns. Nothing is shown; only the two log lines. The way back is Reopen in GTD and unarchive in BB; a turn already interrupted stays interrupted.

## A thread archived mid-turn

From BB 0.50.1's server: the SDK's archive archives the thread and everything under it at once. A turn that is running keeps running for BB's 30-second undo window; one that ends by itself in that time is not interrupted. BB's clean-up of archived threads runs every 10 seconds, so 30 to 40 seconds after the archive it sends the turn a stop request (once, where the Stop button retries) and closes the thread's terminals. A turn that is queued, starting or stopping is stopped at once. Unarchived within the 30 seconds, the turn carries on; after that it has been interrupted and is not resumed. The archive also sends the provider its archive command and starts BB's retirement sweep: once the stopped thread no longer holds its environment, a worktree environment can be retired after its provider's grace period (five minutes by default). The page's Done has always done this.

## The cost and its bound

- **Fewer calls.** The drag no longer lists BB's open threads or reads each archive's reach. On a prompt BB its calls are the page's, call for call (`drag into done` in the recorded calls loses three).
- **Bound unchanged:** each call to BB keeps [plan 074](074-gtd-time-limits-on-calls-to-bb.md)'s limit, the first limit ends the archive, and the drag's archive also ends with the minute's 45 seconds.
- **Data:** one more value in the start-up clearing statement; no new reads, writes or jobs.

## What the owner could notice

- A note he drags into Done archives every linked thread, including one still working, which BB then stops 30 to 40 seconds later; a worktree thread's environment can then be retired.
- A note he moves back into Done after reopening the Project is marked Done a minute or two later, instead of being held.
- The seven-day list's sentence for a replaced move offers moving the note again.
- On his data, nothing at once: no Project was held, no note sat in Done for a Project not Done, and no Done Project had an open linked thread.

## Proof

**Tests fail first.** The first commit pins today's three ways of Done, green on base. The final scenarios and tests, run against base's source, fail where meant to: 9 of 63 note-move scenarios, the 6 drag comparisons, the drag without an archive answer, the recorded calls and 3 unit tests. Those meant to pass on both pass on both: GTD's move not yet landed, the note in both folders, a Project already Done, and reopened, made Someday, then dragged to Done.

| | Base `736ea641` | Final, rebased (`fdef21cf`) |
|---|---|---|
| `npm test` | 589 pass | 597 pass |
| `npm run spec` | 511 + 72 scenarios | 515 + 72 scenarios |
| `npm run test:ui` | 51 pass | 51 pass |
| tsc | clean | clean |

**Changed expectations.**

- `note-moves.feature`: "A thread with a running turn is left open, unlike the Done button" becomes the owner's example (one thread working, one idle, both archived). The reload scenario and the already-Done scenario gain a running thread. The rule for a note back in Done after a reopen is rewritten: its held scenarios now end Done with the thread archived, "Held in Done after a reopen, then marked Done in GTD" is removed (no hold is left to test), and four are added (GTD's move not yet landed, two notes, a stored hold, a replaced move into Done made again). "Fix the fence" joins the Background. The seven-day sentence for a replaced move gains its last clause.
- `test/done-three-ways.test.ts`: the drag's expectations become the page's.
- `test/fixtures/bb-calls.json`: `drag into done` loses its two open-thread listing calls and the read that checked them.
- `test/note-edits.test.ts`: the decision table's reopened row is now a move, with a row for GTD's move not yet landed; the words test drops `status_replaced` and checks the new sentence for each status; the start-up clearing clears a stored `status_replaced`.
- `test/rendered-in-step.mjs`: the note-edits state loses the notice (13 to 12); the replaced state gains a move into Done (5 to 6).

**Log lines.** The drag's `threads_archived` line drops `left_running=…`, which can now only be 0. The held-move warning drops its `status_replaced=…` count.

**Surfaces.** The agent tools, RPC methods and contracts, the CLI and its help, schedules, services, events, settings, mentions and the offline classification table are byte-identical, base and final. Outside them, the `gtd-projects` skill's sentence on what `gtd_change_project` does to linked threads was corrected in its own commit: it said the archive state was left as it was.

**On copies of the owner's data.** Fresh copies of GTD's database (SQLite backup API; integrity ok) and the vault's Areas, Projects, People and Contexts folders, settled once on base. Counted on the copy: no Project held with `status_replaced` and none with the reopen memory, no other hold, no note in Done whose Project is not Done, no Done Project with an open linked thread. Run again after rebasing, base `84c91073` (the `origin/main` rebased onto, with no GTD change) against final `fdef21cf`. Each build ran start-up and 22 minutes, one full rotation and quiet minutes:

- no writes, no archive call, and the vault unchanged;
- tables (times masked), lists, actions, holds and the out-of-step answer identical, apart from each job's measured duration;
- every Obsidian and BB call, minute by minute, identical; BB was asked one read by ID each minute;
- logs identical.

**Inbox Zero's tests**, the same on both: 8 scenarios, 50 steps and 76 tests, all passing (74 before the rebase, on `736ea641` and `f7398396`).

**Rendered review** of the out-of-step view, one run of each build, both widths, in BB's own app with synthetic data. Base: the note-edits state shows 13 notices, `status_replaced` among them; the replaced state 5 edits. Final: 12 notices, each once; the replaced state 6 edits with the new sentences, Done among them, whole at 390 px. The checks, the Obsidian tab's accessible names ("12 to check", "6 to check") and the result passed. The scenarios check that `gtd_read_in_step` lists the same replaced edits in the same words as the page.

## Size

Non-test GTD source is 18,618 lines, against 18,633 at base (−15), counted as in [plan 058](058-gtd-note-area-and-defer-date-taken-in.md#size): the hold, its words, count and reopen memory removed (−12); the `leaveRunning` option removed (−4); the start-up clearing's comment (+1). The drag's call changed in place.

## Live

One reload of GTD on 2026-12-12 at 19:25:30 UTC, from `origin/main` `ca91cdfc` (GTD source identical to `fdef21cf`, the commit the proof ran on).

**Before.**
- A recount on fresh copies, just before the reload, was all zero: no stored `status_replaced` hold or reopen memory, no other hold, no note in Done whose Project is not Done, no Done Project with an open linked thread.
- A consistent backup of GTD's database was taken (integrity ok), with checksums of the Areas, Projects, People and Contexts folders (548 files).
- The catalog check found 156 Projects and no problems; GTD and Obsidian agreed, and no owner had unwritten Action changes.
- GTD was quiet for 15 minutes: its journal and request counters were unchanged from 19:10.
- An Inbox Zero review session was open but idle: five conversations waiting for the owner's decision, nothing applying, and its six threads last active about 18 hours earlier. Read again just before the reload, it was unchanged.

**After, over the next 20 minutes (one full rotation).**
- **Running code:** the running bundle holds the new seven-day sentence and the start-up clearing of `status_replaced`, and no longer holds the old hold words or `left_running=` in the drag's line.
- **No changes:** no vault file and no GTD table changed. GTD and Obsidian still agreed, with no holds, nothing waiting to be written, nothing overdue and no replaced edits listed.
- **Start-up logs:** the same three lines as the previous reload, with no warnings.
- **Agent tools:** a fresh agent session saw the same 48 GTD tools as before. Its `gtd_read_in_step` description was byte-identical to the final build's.
- **Minutes:** every job ran.
  - Each every-minute job ran once in each of the 20 minutes after the reload. None was skipped, and none started more than 1.5 s later in its minute than before the reload. The latest were the conversation checks at 19:26, which ran while GTD's start-up TODO audit was running.
  - The six-minute jobs kept their slots.
  - The extra runs at 19:25:31 are GTD's start-up runs.
- **Later changes, from the owner's own work:** a new Project at 21:52 and a change to a Project at 22:21. Neither changed a status, and nothing has been archived since the reload. Their two warnings, the emoji model being unavailable and a thread suggestion's classification, were already appearing before the reload.

## Review

One independent read-only review (Claude Code, Opus) of the diff, the code it touches and BB 0.50.1's server. Nothing to fix in the code; the drag and the button make the same call, recognition is unchanged apart from the removed hold, and the surfaces and logs change only as declared.

- **The skill's next sentence** still sends an agent to the page's **Archive linked threads** button, and says nothing of an unconfirmed archive or a thread missing from BB's open list. Left, as the skill's correction was to change only the one sentence; raised with the lead.
- **A thread archived mid-turn** was described loosely: corrected to 30 to 40 seconds, a single stop request, terminals closed and environment retirement.
- **What still protects him from an old copy:** the folder-renamed guard is not one, and the iCloud fresh-mirror case and plan 060's known gaps were missing. Corrected.
- **A duplicate did not forget the first look:** left in Plan 076 and fixed in the follow-up below.
- **A stored reopen memory** stays until the status is next written: unread, and now said so.

## Found and left

- **The agent's tool still leaves other threads' running turns open,** not only its own thread and what its archive would reach. That is more than protecting the calling agent. Asked on 2026-12-12, the owner answered "I think all of the threads for the projects should get archived", and asked that GTD record why a Project was marked Done and tell him; both are the next slice's work. **12 December 2026:** done by [plan 077](077-gtd-an-agents-done-archives-running-threads-and-gtd-says-why.md).
- **Fixed in a follow-up.** When the scheduled note listing or the projector finds two notes with the Project's ID, GTD forgets the first look in Done. After the duplicate disappears, the next qualifying look starts a fresh minute. GTD can mark the Project Done and archive its linked threads on a later qualifying look after that wait. The regression starts with one note in Done, keeps a duplicate through two looks, then checks the Project status and linked thread before and after the fresh minute.
- Plan 075's list of what protects him from an old copy still says a note back in Done after a reopen is held; this plan replaces that line.
