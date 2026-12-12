# 074 — GTD: every call to BB itself has a time limit of its own

**Status** · Live since 12 December 2026.

Plans [066](066-gtd-stopping-answers-and-time-limits.md#found-and-left) and [067](067-gtd-wrong-answers-and-dead-branches.md) gave time limits to GTD's calls to other plugins. GTD's calls to BB itself still had none. These calls list, read, start, stop and archive threads, read and write a thread's plugin metadata, and read a thread's events. If BB stopped answering, during a restart, on a busy server or after a fault, the page or the agent waited until it gave up. The minute's work waited for its 45 seconds, and GTD could not stop for a reload while it waited. When BB answers, nothing changes.

## The rule

**A. Each call to BB has its own limit,** through the same `withinLimit` as plan 066. At the limit, GTD stops waiting, writes one line (`GTD time_limit service=bb operation=…`) and treats the call as unanswered.

| Call | Limit |
|---|---|
| One read: threads by ID or a page of 100, a thread, its metadata or events, the personal project, a helper's output | 15 s |
| The copy of a link in a thread's metadata | 15 s |
| Archiving one of a Done Project's threads | 20 s |
| Starting a thread | 30 s |
| Stopping or archiving a hidden helper thread | 5 s, as before |
| A helper's wait for its answer | unchanged: 30 s for naming, 75 s for bio research |

- A read is cancelled at its limit. An archive, start or stop is not: BB 0.50.1 sends these without a signal, so GTD stops waiting and the call may still land. A metadata copy is sent without a signal, as before.
- Page data invalidation is synchronous and returns nothing, so it needs no limit. The bio review's form (`ui.requestInput`) is never timed out ([066](066-gtd-stopping-answers-and-time-limits.md)).
- No retries. GTD does not call again on its own in the same request.

**B. A timeout is never taken as an answer.** It is never read as deleted, archived or started, or as their opposites.

- **The minute's refresh** ends at the first read that reaches its limit. The copies BB did answer are kept. A thread whose deleted-check reached its limit, and those not yet checked, are left as they were, neither forgotten nor marked checked. The job is recorded `failed`; the jobs after it run as before. The next minute starts again.
- **Done** (page, tool, or a note dragged into Done) stops asking BB at the first call that reaches its limit. It makes no further archive, no confirming read and no final list. The Project stays Done. The threads are reported as they are when an archive is unconfirmed today: the page says "Project marked Done in GTD. Check its linked threads before archiving again.", and the tool says `threadArchive: unconfirmed`. Done's archive also stops waiting when its caller gives up, so nothing holds GTD's stop for a reload. A drag's archive ends at its 20 seconds or the minute's 45, whichever comes first.
- **A start** that reaches its limit is "not confirmed", with today's words. The request stays recorded. A late start is linked when BB announces it, or by the minute's lookup, and the same request ID answers it.
- **A link** whose thread read reaches its limit is not made. A link whose copy reaches its limit stands in GTD, with its copy counted as failed, as a refused copy is today.
- **A suggestion read or decision** that reaches its limit answers that it could not check.

**C. A helper thread BB starts late is tidied.** A helper's start also ends when its request does: when naming's own 30 seconds run out, or the person leaves the page. Naming and bio research start a hidden helper. If GTD stops waiting for the start, at its limit, at its request's own limit or because the person left, and BB then starts the thread, GTD archives and then stops that thread, once, each within 5 seconds. It writes one line with the thread ID and the outcomes (`GTD helper_late_start helper=… thread_id=… archive=… stop=…`). If GTD has stopped by then, it does nothing. A start that fails late is left quiet.

**D. A late link copy does not undo a later change.** Once GTD stops waiting for a thread's copy, BB's copy of that thread is in doubt: the late copy may land after a later one. It stays in doubt until BB confirms a copy that GTD sent when no earlier copy was still landing. While it is in doubt:

- a later successful copy does not clear the thread's failed-copy count;
- the minute's lookup of a lost start does not take that thread's links from BB's copy.

Two things read BB's copy back into GTD: the one-time import, which keeps GTD's record for a thread whose copy failed, and the lookup of a start whose answer was lost. The second is guarded here. A copy BB refused at once is treated as before.

## The cases

| Situation | Before | Now |
|---|---|---|
| BB answers promptly | — | Every call, its order, inputs and answers identical, and every row written the same |
| The minute's thread list does not answer | The refresh waited for the 45 s signal | One line at 15 s; the refresh ends; the next minute recovers; overdue after three |
| A deleted-check does not answer | Ended by the 45 s signal and taken as "not deleted" | The answered copies kept; that thread and the rest unchecked; the pass ends |
| Done's archive does not answer (page or tool) | Waited until BB answered, and GTD's stop waited too; the tool answered once the agent gave up | Unconfirmed at 20 s; nothing more asked; the next minute records what BB did |
| A drag into Done, archive does not answer | The minute's work did not finish until BB answered | Ends at 20 s or the 45, whichever is first; unconfirmed |
| A start does not answer | Waited until BB answered | Not confirmed at 30 s; a late start is linked and answered to the same request |
| The personal project read does not answer | Waited until BB answered | Not confirmed at 15 s; nothing claimed |
| A link copy does not answer | Waited until BB answered | The link stands; its copy counted; the next change does not wait |
| A suggestion read does not answer | Waited until the caller gave up | Could not check, at 15 s |
| A naming or bio helper start does not answer | Waited until BB answered; the helper was then tidied | Answers within the request's limit; the late helper tidied, with one line |
| A helper's stop or archive does not answer | Waited until BB answered: BB ignores the 5 s signal GTD sends | 5 s, with the time-limit line |
| GTD stops for a reload while BB holds a call GTD stopped waiting for | — | No admission held, no rejection unhandled, nothing done twice, whether the call later succeeds, fails or never answers |

## The cost and its bound

- **On a prompt BB, no extra call.** The recorded calls of the import, the minute, every owner action and a minute with a lost start are identical to the base build's, call for call.
- **Worst case to an answer when BB stops answering:**
  - Done on the page or through the tool: 20 s after the last call BB answered, because the first unanswered call ends it.
  - Done by drag: at most 20 s, and never past the minute's 45.
  - A thread start (Project, Area, relationship review): 30 s at the start, 15 s at the personal project read. Starting from an Action first asks for a title, within that helper's own limit.
  - A link: 15 s. A suggestion read or decision: 15 s.
  - Naming: its 30 s, then 5 s each to archive and stop its helper. Bio research: its 75 s, then 5 s each.
- **The limits are per call.** A BB that answers each call just inside its limit is not bounded overall.

## What the owner could notice

- When BB is slow or restarting, pages and tools answer within the times above, with the same words as an unconfirmed result today.
- GTD can stop for a reload while BB holds an archive or a start.
- Nothing else. On a responsive BB, every page, tool and count is unchanged.

## Found and left

- **A start left unreconciled blocks later starts for the same Project or Area.** This happens when BB refuses a start, at once or after the limit, or the start is never found. The request row keeps no thread ID, and every later start for that Project or Area answers "An earlier creation request still needs reconciliation." A late refusal behaves exactly as a prompt one does today, and a test shows it. The owner's database had no unreconciled requests when counted, so none blocks a Project or Area.
- **A late copy that lands keeps its thread counted** as a failed copy until a later copy succeeds. This is the cautious direction.
- **A deleted-check that keeps timing out** fails the refresh at the same thread each minute, so the lookup for lost starts does not run. Starts are still recorded when BB announces them, or when the request is repeated.
- **No time-limit line is written** when the caller has already left before a call's limit runs out. The answer is the same.
- **A limit reached inside a suggestion's automatic link check** also writes the association's own line and `thread_suggestion stage=auto_link category=unknown`, as any other failure there does.
- **A helper BB starts after GTD has stopped** is left running. GTD does nothing after it stops.
- **The doubt over a thread's copy is held in memory, so this case is not covered across a reload.** The saved failed-copy count survives a reload, but the lookup of a lost start does not read it, so that a copy BB refused at once behaves as before. After a reload, a lost start found later can take back a link he removed, from a copy that landed out of order before the reload. It needs a link copy to reach its limit, a later change to the same thread, the late copy landing after it, a reload, and a lost start for that thread.
- **Naming's own start limit cannot fire.** Naming's 30 seconds start before the start's own 30, so a start BB does not answer ends at naming's limit, logged as `GTD action_project_name cancelled` with no time-limit line. Here "cancelled" means BB was slow.
- **A person who leaves while BB is starting a helper** is now answered at once, even if BB would have answered a moment later. The helper is tidied by the late path: for bio research, archived then stopped rather than stopped then archived, with the `helper_late_start` line. No helper is left running. The calls comparison does not cover a person leaving.
- **Helper tidying continues after a limit.** A naming or research helper is still archived and stopped, within 5 s each, after another call in that request reached its limit. This tidies GTD's own helper, so it does not break "stop asking BB".

## Size

Non-test GTD source is 18,625 lines, against 18,481 at the slice's base (+144), counted as in [058](058-gtd-note-area-and-defer-date-taken-in.md#size):

- **New behaviour: +130.** The limits on each call, the caller leaving Done's archive, the helper's late tidy (`core/helper-threads.ts`, 36), the doubt over a late copy and its guards, and the refresh keeping answered copies.
- **Wiring: +14.** Imports. The log and lifetime parameters replace existing lines one for one.
- **Everything else: 0.**

## Proof

Measured in scratch jobs on the base (`575c8a6b`) and the last code commit (`0d7bd386`), after the review's fixes. The commits were then rebased onto two Inbox Zero and Fastmail commits on `main`, which touch no GTD file (the last code commit became `9ae272ac`). On the rebased head, the GTD suite, scenarios and UI tests passed again with the same counts, and Inbox Zero's tests, now 8 scenarios, 50 steps and 74 tests, all passed.

**Tests fail first.** The slice's first two commits are tests only: pins of what the base build did when BB did not answer, and a recording of every call GTD makes to a prompt stand-in BB. The 20 scenarios as first written, run against the base build's source, all fail. The three added after the review fail against the code before their fixes. Each guard, taken out in turn, makes its scenario fail: the copy in doubt (three ways), the found start's guard, the caller leaving Done's archive, a timed-out deleted-check taken as an answer, the refresh thrown away or marking unchecked threads checked, the archive's and the start's limits, the late helper's tidy, and the tidy after GTD stopped.

| | Base | Final |
|---|---|---|
| `npm test` | 562 pass | 585 pass |
| `npm run spec` | 502 + 72 scenarios | 502 + 72 scenarios |
| `npm run test:ui` | 51 pass | 51 pass |
| tsc | clean | clean |

**Changed expectations.**

- `test/bb-calls.test.ts`: the base pins of this slice became the final scenarios.
- `people-doors.test.ts`: the bio research's list of timers gains the new limits: the personal project, the start, the output, and one limit for each of the stop and the archive, around the 5-second signals they had.

**Calls on a prompt BB.** The recording covers the import, a minute, linking and unlinking from the page and the tool, the suggestion read and accept, every thread start (Project, Area, relationship review, Action; page and tool; a lost reply; a retry), naming, bio research, BB's announcement of a thread, a minute with a lost start, the suggestion check, Done from the page and the tool, the minute after, and a drag into Done. It is identical, call for call, inputs included, on the base and final builds.

**Surfaces.** The agent tools, RPC methods and contracts, the CLI and its help, schedules, services, events, settings, mentions and the offline classification table are byte-identical.

**On copies of the owner's data.** Both builds ran on fresh copies of GTD's database (SQLite backup API; integrity ok) and the vault's Areas, Projects, People and Contexts folders (548 files), settled once on base. BB's side answered from the copy's own thread records. Each build ran start-up and 22 minutes, one full rotation and 9 quiet minutes.

- No writes on either build, and the vault was unchanged.
- Tables (times masked), lists, actions and the out-of-step answer identical, apart from each job's measured duration.
- Every Obsidian and BB call, minute by minute, identical. BB was asked one list by ID each minute.
- Logs identical.
- Every-minute run times (ms), all 22:
  - base: 303 245 250 252 268 321 224 342 434 536 292 240 221 233 224 240 226 192 252 338 354 251;
  - final: 323 230 245 254 268 238 194 260 347 349 250 240 258 230 215 258 221 192 257 323 333 244.

**Unreconciled starts.** A copy of the owner's database held 63 start requests, none unreconciled, so none blocks a Project or Area.

**Inbox Zero's tests**, identical before and after: 6 scenarios, 37 steps, 72 tests, all passing.

**Rendered review:** none. No page, word or contract changed.

## Review

One independent read-only review (Claude Code, Opus), with two re-reads of the fixes.

- **Must fix, fixed.** Naming's own 30 seconds always ran out before the start's limit, and only a start at its own limit was tidied, so a helper BB started late was never archived or stopped. The start now also ends with its request, and a late thread is tidied whatever ended the wait.
- **Should fix, fixed.** One deleted-check at its limit threw away the whole refresh, so a check that stayed slow meant no minute made progress. The copies BB answered are now kept.
- **Should fix, fixed.** Guarding the found start only while a late copy was still landing let a copy that landed after a later one bring back a link he removed. BB's copy now stays in doubt until a later copy, sent once nothing was landing, is confirmed.
- **Notes, recorded under Found and left:** a promptly refused copy is taken back as before (pinned by a test); a late copy's count; the lines from a limit inside the automatic link check (comment corrected); no time-limit line when the caller left first; a person leaving while a helper starts; naming's own start limit; the doubt lost at a reload.

## Live

Went live in one reload through BB's local-path reload, at 16:41:44–16:41:46 UTC, keeping GTD's ID, settings, enabled state and data. Only GTD restarted.

**Before the reload:**

- a backup of GTD's database (SQLite backup API; integrity ok);
- checksums of the vault's Areas, Projects, People and Contexts folders (548 files);
- the catalog's status and check: 156 Projects, no problems;
- the out-of-step view: it agrees, nothing held, nothing waiting to be written, so no owner had unwritten Action changes;
- no Inbox Zero review running or started that day;
- GTD quiet: no Action, Project, Area, person, journal, request or mutation row changed from 16:27:31, when the recorder started, to the reload.

**After the reload,** over 20 minutes, reads only:

- no Action, Project, Area, person, journal, request or mutation row changed;
- no vault file changed, and none is newer than the reload;
- the out-of-step view agrees, with nothing held and nothing waiting;
- every job ran after the reload, and none is overdue;
- GTD logged the same three start-up lines as at the previous reload, once each, and no warnings;
- the minute's work started at :06.9–:07.0 in every minute, 15 before and 21 after, with none skipped or late. The thread-link job started 8.1–12.7 s into each minute, as before, and took 11–28 ms against 12–98 ms before. The reload's own start-up pass ran once at 16:41:46.7;
- a fresh agent session sees the same 48 GTD tools before and after, with `gtd_draft_person_bio`'s description unchanged;
- the running server bundle is the newest `server.cjs` under BB's plugin runtime folder, written by the reload at 16:41:45 UTC. It holds `helper_late_start`, which only the new source has. The checkout's own `dist/server.js` was not rebuilt.
