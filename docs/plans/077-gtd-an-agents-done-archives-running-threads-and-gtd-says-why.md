# 077 — GTD: an agent's Done archives running threads too, and GTD says how each Project became Done

**Status** · Delivered in `2cd647e9` and verified in the running installation.

[Plan 076](076-gtd-a-note-moved-into-done-runs-the-done-button.md) left the agent's `gtd_change_project` keeping every running turn open. Asked on 12 December 2026, the owner answered "I think all of the threads for the projects should get archived", and asked that GTD record why a Project was marked Done and tell him.

## The rule

**An agent's Done archives every linked thread, running ones included, except the thread it was called from and any linked thread whose archive would reach that thread** (BB archives a thread with everything under it). A thread with a turn pending, starting, running or stopping is archived like any other; the re-read that kept such a thread open is gone, and so is `threadsLeftRunning` in the answer. A running turn in an archived thread carries on for about 30 seconds and is then interrupted; unarchiving the thread within that time lets it carry on ([plan 076](076-gtd-a-note-moved-into-done-runs-the-done-button.md#a-thread-archived-mid-turn)). The tool description and the `gtd-projects` skill say so.

**GTD records each Done in its journal: when, the route, and what it did to the linked threads.** It says so wherever he would look, in words from one function (`domain/hold-words.ts`), with times in UTC−7:

- **The Project page** of a Done Project, under its title, and **`gtd_list_projects`** (`done`: `at`, `route`, `threadId`, `threads`, `words`), in the same words.
- **The Obsidian tab and `gtd_read_in_step`:** "Projects marked Done from Obsidian", for seven days, with how to undo it. It is counted in the tab's number, as "Edits GTD replaced" is, and, like it, has no effect on `agree`: a Done from Obsidian is not a reason for GTD and Obsidian to disagree.

A Done from before this slice shows nothing, and no reason is ever guessed.

### The record

Three columns are added to `gtd_project_journal` at start-up, the way earlier columns were (`ALTER TABLE ADD COLUMN`, once):

| Column | Holds |
|---|---|
| `route` | `gtd` (the GTD app's call), `agent` (`gtd_change_project`), `note` (a note moved into the Done folder), or NULL: not known |
| `thread_id` | The thread an agent's call came from |
| `threads` | On a `done` row, once its archive ends: `{linked, archived, already, leftOpen}` or `{unconfirmed: true}`. NULL while it runs, and for good if GTD stopped before it ended |

- `linked` is GTD's record of the Project's linked threads. Of them, `archived` were archived by this Done, `already` were archived in BB when Done read them, and `leftOpen` were left for the calling agent. A linked thread BB no longer had, or that left BB's open threads while Done listed them, is in none of these, and no sentence speaks of it.
- `unconfirmed` is written only when the archive ended without confirming: a time limit, an error or the caller giving up.
- Repeating a Done request still archives any remaining eligible threads while the Project is Done. Only the operation that made the Project Done can write the journal outcome. If shutdown left the outcome empty, a repeat leaves it empty.
- **The route is true for every caller.** The only caller of the `changeProject` RPC in this repository is GTD's own app (`app.tsx`, the Project page's and an Area row's "Mark as done"). Inbox Zero calls no GTD method (its `callRpc` calls go to fastmail, checklist and obsidian). BB tells a plugin only whether a call came from a client or another plugin, so a client call (GTD's pages, `bb plugin rpc call gtd changeProject`, an HTTP call) is recorded `gtd`, and its words "Marked Done in GTD" are true of all of them. Another plugin's call is recorded NULL and shows no reason.
- **The IDs of the threads a Done archived** were asked for at checkpoint 1, for a later slice that would show them, and withdrawn the same day on the owner's answer: not recorded.

### The words

| Route | First sentence |
|---|---|
| `gtd` | Marked Done in GTD on 12 December 2026 at 2:02 pm. |
| `agent` | Marked Done on … by an agent in a thread. ("a thread" links to it; "by an agent." with no thread) |
| `note` | Marked Done on … because its note was moved into the Done folder in Obsidian. |

| `threads` | Then |
|---|---|
| NULL | nothing more |
| `unconfirmed` | GTD could not confirm that its linked threads were archived. |
| `linked` 0 | It had no linked threads. |
| otherwise | The non-zero parts in order: "3 linked threads were archived; 1 was left open so the agent could finish its turn; 2 were already archived." |

When it archived any, or is unconfirmed: "Reopening the project leaves its threads archived; unarchive any you want back in BB." The words do not name the control ("Mark as done" on the page and the Area rows), so they are true for each.

In the Obsidian tab, the thread sentence then "To undo, reopen the project in GTD, then unarchive its threads in BB; reopening leaves them archived." (some archived or unconfirmed), "To undo, reopen the project in GTD." (none archived) or "To undo, reopen the project in GTD; if any of its threads were archived, unarchive them in BB." (not known).

## The cases

Done three ways over the same linked threads, in the stand-in BB (`test/done-three-ways.test.ts`). The tool's outcome now differs from the page's only where the calling thread is concerned:

| Linked threads | Page | Tool, before | Tool, now | Drag |
|---|---|---|---|---|
| One mid-turn, one idle | both archived | idle archived; 1 left running | both archived | as the page |
| Only running | all archived | none | all archived | as the page |
| Queued, starting or stopping a turn | archived | left | archived | as the page |
| Idle, with a child mid-turn | both archived | both left | both archived | as the page |
| A turn starts after Done first read it | archived | read again, left | archived | as the page |
| Archived elsewhere while Done runs | not archived | not archived | not archived | as the page |
| Project already Done | still-open threads archived | the same | the same | nothing |
| BB does not answer the archive | unconfirmed at 20 s | the same | the same, now for a running thread too | the same |
| **The calling thread is linked** | archived | left | **left; the others archived** | — |
| **The calling thread is a child of a linked thread** | both archived | left | **the parent left; the others archived** | — |
| The calling thread not linked | — | running ones left | every linked thread archived | — |

The tool lists BB's open threads and follows the calling thread's parent, lifecycle owner and hidden fork source. It reads any missing ancestors by ID because BB can reach an open caller through an archived thread.

What GTD shows (`test/done-reasons.test.ts`):

| Case | Page and `gtd_list_projects` | Obsidian tab |
|---|---|---|
| Mark as done | route `gtd`, thread counts | — |
| An agent's Done from a linked thread | route `agent`, the thread linked, 1 left open | — |
| A note moved into Done | route `note` | listed seven days, +1 to its number, `agree` unchanged |
| Reopened | nothing | no longer listed |
| No linked threads; some or all already archived; one gone from BB | the counts BB showed | — |
| Archive unconfirmed | "could not confirm" | — |
| Read while the archive runs; GTD stopped before it ended | the route alone, also after a reload | — |
| Done before this slice; another plugin's call | nothing | — |
| Reopened and Done again | the later Done | — |
| Archive linked threads on a Done Project | the Done's words unchanged | — |
| Made Someday by an agent | route recorded; nothing shown | — |

## The cost and its bound

- **Per Done:** the journal row it already writes carries the route, and one `UPDATE` of that row by request ID writes the counts when the archive ends. The tool's archive makes one read fewer per thread (`done tool` in the recorded calls reads one thread by ID where it read two).
- **Per read of Projects** (page, `gtd_list_projects`, CLI): one query of Done Projects against the journal, through its existing `(project_id, sequence)` index. The journal gains one row per status change and is never pruned; it holds 26 rows today.
- **Per read of the Obsidian tab:** one query of the journal's `note` Done rows of the last seven days.
- **Bound unchanged:** each call to BB keeps [plan 074](074-gtd-time-limits-on-calls-to-bb.md)'s limits. No new job, schedule, call to BB, write to the vault or Obsidian call.

## What the owner could notice

- An agent's Done archives linked threads that are mid-turn; BB stops each turn 30 to 40 seconds later, and a worktree thread's environment can then be retired. The thread the agent works in, and a linked parent of it, stay open.
- A Done Project's page says when and how it was marked Done and what happened to its threads. Every Project Done today shows nothing: 69 of the 71 were Done when GTD imported its catalog, and the 2 made Done in GTD since have no route.
- After a note is moved into Done, the Obsidian tab lists the Project for seven days, and its number counts it.
- `gtd_list_projects` gains `done` on Projects GTD recorded.

## Found and left

- **Telling him in the thread or on his phone.** Read, not tried, from SDK 0.6.157 and BB 0.50.1 on 12 December 2026:
  - A line in the thread's timeline: no such call. `threads.send` always starts a turn, and BB refuses it on an archived thread.
  - Plugin metadata shown in GTD's thread context segment: BB replaces that row with "Thread is archived" and Unarchive on an archived thread, and draws no plugin segment.
  - A row under the thread's header (`app.slots.experimental_threadHeaderRow`), read from GTD's database: BB draws it with no archive check. The only way that works; a new app registration.
  - A live signal (`bb.realtime.publish`) shows nothing by itself.
  - A push notification through the push-notifications plugin's `notifications.send`: works with BB closed, but the title, body and IDs leave the server (Expo, then Apple or Google).
  - Renaming the thread replaces his own title.

  The owner was asked on 12 December 2026 whether he wanted the row under the thread's header or a phone notification, and answered "no need for either".
- **One open linked thread on a Done Project** (1 of 12 linked to Done Projects, in GTD's copy of BB's links). Nothing in this slice archives it; left alone.
- **GTD's pages are not told apart from other clients** (the CLI's `rpc call`, an HTTP call): BB does not say. The words are true for all of them.
- **A Done from before this slice** shows nothing. Of today's 71, 2 have a `done` journal row whose route is not known.

## Size

Non-test GTD source is 18,770 lines, against 18,618 at base (+152), counted as in [plan 058](058-gtd-note-area-and-defer-date-taken-in.md#size):

- **The words:** +45 (`domain/hold-words.ts`).
- **The record:** the journal's columns, the route through each door, the counts written when the archive ends, and reading them back for the page and `gtd_list_projects` (+66).
- **Showing it:** the Project page's line, the Obsidian tab's section, `gtd_read_in_step`'s list and the contracts (+47).
- **The agent's Done:** the running-thread check and its re-read removed (−6); the tool descriptions changed in place.
