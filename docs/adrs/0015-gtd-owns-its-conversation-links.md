# 0015 — GTD owns the links to a Project's conversations

**Status** · Accepted. First applied in [plan 055](../plans/055-gtd-threads-linked-to-a-project-or-area.md). Amends the live-source list in [ADR 0011](0011-show-gtd-from-its-own-copy.md#amendment-what-works-without-the-source).

## Context

A Project or Area has conversations of two kinds: email correspondence and BB threads. GTD already keeps its own record of a Project's email conversations. The links between BB threads and Projects or Areas lived somewhere else: in GTD's plugin metadata on each BB thread. To answer "the threads of this Project", GTD walked every thread in BB, and the Project page asked BB's sidebar list which threads it had loaded. GTD's view of its own Projects depended on a query to another domain at the moment it was needed.

That walk was cheap (plan 055 measured about 0.2 s for 1,576 threads). Speed was not the reason to change it. The reason is coupling. A Project page, a read tool and Done should not have to know how another domain stores or lists its records, or be as available as that domain.

## Decision

- **The link is GTD's.** Which BB thread belongs to which Project or Area is GTD's data, kept in GTD's database beside, and separate from, a Project's email conversations. Both are kinds of one idea: a Project's conversations. BB owns the thread itself.
- **GTD keeps a display copy of what it shows.** For each linked thread GTD keeps the thread's title, whether it is archived, when it was created and when GTD last refreshed it. This is a copy under [ADR 0011](0011-show-gtd-from-its-own-copy.md), not ownership.
- **Other domains are reached by commands and events, never by a query at view time.**
  - GTD follows BB by the events BB publishes (archived, unarchived, deleted, and the title a thread has when it goes idle).
  - A scheduled pass backs the events up. It reads a bounded number of recorded threads by ID, least recently refreshed first, and writes only GTD's database.
  - Starting or archiving a thread is a command to BB.
- **Reads never ask BB.** Reading a thread's links, "the threads linked to this Project or Area" and the pages read GTD's record only.
- **Safety checks at command time are allowed.** Before linking a thread, GTD checks that BB has it, by ID. Before archiving a thread, Done reads that thread's current state from BB, by ID, so that a thread mid-turn is never archived. These are checks inside a command, not reads for display.
- **A link change commits in GTD first.** Its answer is GTD's commit. GTD then writes the link into the thread's BB metadata as a best-effort copy, so that the build before can still read it. A failed copy is logged once and counted in status. No background job writes to the owner's threads to repair it. The copy can be dropped once nothing reads it.
- **First fill.** A one-time import reads every link from BB's metadata exactly as BB holds it, with each thread's title and archived state, in one transaction. It is the only remaining walk of BB's threads. Until it completes, reads that need the record answer that GTD has not recorded its thread links yet, and Done does not archive.
- **Only email is projected to Obsidian.** Nothing about threads is written to a note.

## Consequences

- Project pages, read tools and Done answer from GTD's record with BB offline, apart from Done's per-thread safety reads. A change made in BB shows when its event arrives, or at the next scheduled pass if the event was missed. BB has no rename event, so a title changed between turns shows at the next pass.
- A thread GTD starts is recorded when BB confirms it, in the same transaction that confirms the request. If BB's reply is lost, BB's creation event records it. If GTD missed the event too, the next pass looks only among the threads GTD itself started since it asked.
- Going back to the build before this record loses every link change whose BB copy failed, because that build reads only BB's metadata. Status counts those threads.
- Other plugins and BB see only what they did before: GTD's metadata on each thread is still written, and no contract another plugin reads changed.
