# 041 — Project conversations and Area mail read only GTD's own data

**Status** · Delivered and running on local-path BB. Continues [040](040-gtd-area-pages-and-contexts-read-gtd-data.md) under [ADR 0011](../adrs/0011-show-gtd-from-its-own-copy.md).

## Owner decisions

1. **A Project's saved email conversations are GTD's.** GTD keeps each Project's Active, Archived and Snoozed conversations (with return dates) and their order. Every change is one SQLite transaction: the list, a journal entry, the request outcome and the mark for projection. That covers add, archive, snooze, change date, unsnooze and the refresh that returns due or unread snoozed conversations. A change works with Obsidian unreachable, and repeating an operation ID returns the first outcome.
2. **The note follows.** The projector writes the note's three conversation sections to GTD's lists and nothing else in the note.
3. **An Obsidian edit is taken in on the TODO audit's read.** The read happens about every 11 minutes. An edit is taken in when GTD's list has not changed since GTD last wrote or read the sections. If both changed, the list is held with slice 6's hold line, and nothing is overwritten. A hold covers only the conversation sections and never stops TODO or Relationships delivery.
4. **Mail status stays live.** Mailbox lookups are unchanged, but they are fed from GTD's lists. Mail status is not cached. Inbox Zero's contracts are unchanged, except that a read before the import returns the waiting state (see known gaps).
5. **An archived conversation can return to Active** through `gtd_unsnooze_correspondence`. There is no new panel control.
6. **A missing Project note** keeps its conversations. The projector holds the list as `note_missing` and creates no note, as it does for Standards.

## Outcome

Project pages, the Correspondence panel, the Area mail markers and the correspondence read tools show GTD's lists at once and work with Obsidian unreachable. Opening a Project page returns due snoozed conversations to Active as one GTD change. No GTD page or read tool calls the vault to show conversations.

## Design

- **Storage.** [`adapters/conversation-sqlite.ts`](../../plugins/gtd/adapters/conversation-sqlite.ts) defines three tables:
  - `gtd_project_conversations`, keyed by (Project, URL);
  - `gtd_project_conversation_sync`: the revision, the lists last written or read in the note (the baseline), the note version, whether a write is pending, and any hold;
  - an import marker.

  Requests and the journal use the Project tables. The revision is the paging `version` the list tool returns. Conversation IDs remain sha256(URL).
- **Application.** [`application/correspondence.ts`](../../plugins/gtd/application/correspondence.ts) holds the view, the changes, the take-in rule, the import and the 40-per-list limit. Active keeps room for the snoozed conversations, as today, and a section read with more than 40 active and snoozed conversations together is not imported or taken in. A title is stored with single spaces, as a note reads it back. Returning due conversations moves only those still snoozed to the date found due, in one transaction, so a date changed meanwhile stands. Pages and tools list Snoozed by return date, as before. [`core/correspondence-tools.ts`](../../plugins/gtd/core/correspondence-tools.ts) maps the panel, agent and Inbox Zero calls onto it and keeps their reply shapes. The `receipt` and `uncertain` outcomes are gone, because a change no longer sends anything to Obsidian.
- **Projection.** The existing projector writes each changed section through Obsidian's `writeNoteSection` (with `preserveTodo`), against the note version, under the existing per-note hold. It only writes when the sections still show GTD's list or the baseline; otherwise the list is held as `conversations_edited`. A line it already finds, in any of the three sections, keeps its text exactly as written. A new section goes at the end of the note, as today. Sections that lose a conversation are written before sections that gain one, so a move cut short between its two saves never lists a conversation twice; the next pass finishes it.
- **Take-in.** The scheduled pass already reads a page of TODO-audit owners each minute, so every Project note is read about every 11 minutes. The pass now reports which notes it read and at which version. GTD reads the conversation sections only of notes whose version changed since GTD last wrote or read them:
  - if the sections equal the baseline, GTD's change is still to be written;
  - if they equal GTD's list, the two are settled;
  - if GTD has nothing pending, the edit is taken in with one journal entry;
  - otherwise the list is held.

  The pass logs `conversation_refresh` with the time of the audit step.
- **Area notes are read by two checks.** A top-level Area note is a TODO-audit owner, so the audit reads it about every 11 minutes. Slice 6's 5-minute version check also reads it, for its Standard. The Standard take-in was not moved onto the audit's read, because a child Area's note is not a TODO-audit owner and its Standard would never be read.
- **Holds wait for the note.** These holds are excluded from projection passes until the note's version changes or the owner changes the list: `conversations_edited`, `conversations_invalid` (a line other than a conversation link), `section_unreadable` (for example two headings), `section_refused` and `note_missing`. The panel shows one plain hold line; the list tool returns `notUpdated`; catalog status lists each held Project by ID and category.
- **Import.** The first start reads every Project note's sections exactly and writes nothing to the vault. It runs right after the Project import, before the Area import. A Project gets an empty list only when a complete listing shows its note is absent. The import waits, names the category, and is retried every 5 minutes when:
  - Obsidian is unreachable;
  - the listing is incomplete;
  - a section cannot be read exactly (`conversations_invalid` or `section_unreadable`);
  - a note still has an older `## Correspondence` section (`legacy_section`).

  While it waits, the panel shows the earlier slices' waiting message (stage `correspondence`). The panel reloads by itself when the import finishes, because the inventory revision includes it.
- **Saves never wait on the vault.** A change is a synchronous SQLite transaction and does not use `withWrite`. Measured on copies, an archive took 0.8 ms on its own and 1.0 ms started during a 665 ms scheduled round of 31 vault reads.

## Not in this slice

- Any new operation, or any change to how pages look, beyond the waiting message and the hold line.
- Caching mail status, changing what the mail plugins are asked, or changing mailbox state.
- Changes to the Obsidian plugin or to Inbox Zero.
- Harnesses, fences or rehearsal modes.

## Known gaps

- Inbox Zero still has two messages that tell the owner to look in Obsidian after a refused add (`deck.ts` and `review-items.ts`). They are stale but harmless; Inbox Zero has its own owner.
- A note whose TODO section is held gets no conversation take-in until the TODO hold clears, because the take-in rides on the TODO audit's read.
- While the import waits, `gtd_list_correspondence` returns `not_read` rather than the waiting category; the panel and catalog status name the category.
- An Obsidian edit to the sections can take about 11 minutes to show.
- Before the import, `readCorrespondence` returns `{ waiting }`, which Inbox Zero's reply schema does not accept; Inbox Zero shows its own read failure. This lasts only until the one-time import completes.
- A section GTD changes is rewritten from its lines, joined by single newlines: each line stays as written, but blank lines between list items are not kept.
- Two conversations swapping sections in one pending change can still leave one listed twice if the pass stops between the saves. The cause is that a change to the three sections is three section writes, not one write. The list is then held as `conversations_invalid`. The owner clears it by removing the duplicated line from the note; GTD then writes its list on the next pass.
- **For the small Obsidian change.** Two faults in Obsidian's section writer can be fixed together:
  - the blank line it omits after TODO (above);
  - writing several sections of one note as one write, so the swap case cannot leave a duplicate.
- `readCorrespondence` no longer returns `incomplete: false`; no consumer read it.
- **Obsidian's section writer omits a blank line.** When a note ends with its TODO section and no blank line, and GTD asks the writer to keep TODO unchanged (`preserveTodo`), a new section's heading follows TODO's last line directly. Today's link writer put a blank line there. This is a fault in Obsidian's section writer. It affects the Standard and Relationships sections too, so one small Obsidian change can fix all three. It renders the same. GTD keeps `preserveTodo`.
- **Limits.**
  - GTD's contract allows at most 40 conversations per list.
  - Obsidian's link reader stops at 40 links. GTD no longer uses it.
  - Obsidian's section reader and writer refuse a section over 16,000 characters.

  After this slice, the import and the take-in depend on GTD's own section parser (40 entries per section) and on Obsidian's 16,000-character section read. The projection depends on the writer's 16,000-character limit. An archive is refused when the Project's Archived list already has 40. The largest live list is an Archived list of 33. The limit is unchanged in this slice.

## Size

Non-test GTD source was 13,114 lines before this slice and 13,412 after (+298).

- **Added:**
  - the application module (+219);
  - SQLite (+84);
  - the projector and the conversation source (+78);
  - the memory store (+25);
  - the line keeping and Area lookup in `core/correspondence.ts` (+7);
  - the app's category words (+2).
- **Removed:**
  - the Obsidian correspondence reads, writes and receipts (−56);
  - the old tool paths and receipts (−39);
  - `server.ts`, after the shared `waited` helper replaced six waiting blocks (−10);
  - the panel's receipt handling (−6);
  - the contract (−5);
  - the TODO audit's link-write guard (−1).

## Acceptance

[`features/correspondence.feature`](../../plugins/gtd/features/correspondence.feature) covers:

- changing conversations, repeats and the journal;
- the 40 limits;
- snoozing against mail status, and the refresh;
- the state before the import;
- the projection, which leaves the rest of the note alone and keeps lines as written;
- take-in, holds and the hold line;
- the missing note;
- with Obsidian offline: the panel, the agent and Inbox Zero, and opening the Project page;
- the audit read logging its time;
- a held list beside TODO and Relationships delivery;
- the Area markers.

It runs against the in-memory and SQLite stores, with its `@vault` and `@installation` rules on SQLite. [`features/upgrade.feature`](../../plugins/gtd/features/upgrade.feature) adds the one-time import and its waiting categories. [`features/projection.feature`](../../plugins/gtd/features/projection.feature) adds a renamed note and a held list that does not stop a note moving.

A trial on fresh copies of the owner's data ran with the final build and the real Obsidian plugin.

- **The import:** it read 571 conversations in 155 Projects without waiting and changed no vault file.
- **The changes:** 12 changes across every note shape present:
  - adds on notes with no sections;
  - archives on Active-only notes;
  - archived-to-active on Archived-only notes;
  - snoozes on notes with both.
- **The results:**
  - nothing was held, and every other file was unchanged;
  - 11 notes were byte-identical outside the three sections; the twelfth is the blank-line gap above;
  - 8 of the 9 changes that today's Obsidian link writers can also make gave byte-identical notes.

## Rendered review

The `correspondence` and `area-mail` modes of [`test/rendered-review.mjs`](../../plugins/gtd/test/rendered-review.mjs) were run in a disposable BB with synthetic data, before and after, at 1280 and 390 px. Each was driven with the keyboard. The after run adds:

- the hold line for a held list (`conversations_edited`);
- the waiting message while the import waits because Obsidian is unreachable;
- the new "Email could not refresh." text.

Its stubs follow the new contracts: no receipts, and no `incomplete`. Every screen both runs share looks the same. The modes that need Obsidian Desktop (`native-refresh`) cannot start in the disposable environment and were not run.

## Done

The update is running in the owner's existing BB installation. Before the reload:

- the GTD database was backed up;
- the vault's Areas, Projects, People and Contexts folders (542 files) were checksummed;
- every Project's conversations and every Area's mail markers were captured twice, 13 minutes apart, as counts, states and private hashes. The two captures matched.

A trial of the final build on fresh copies imported every conversation without waiting and wrote nothing. Its 121 Project lists equal the live panel's lists by hash. With Obsidian refusing every call, showing every Project's conversations, the review read, the list and open tools, and every Area's mail markers attempted no vault call.

No Inbox Zero review was in progress or due when GTD was reloaded. Inbox Zero's scheduled jobs do not call GTD.

After the reload:

- The one-time import took in 571 conversations in 155 Projects in about 30 seconds, with nothing waiting and nothing written.
- The first scheduled pass logged the audit read: one audit step took 975 ms, and nothing was taken in or held. GTD logs later passes only when something changes.
- Everything matched the captures:
  - all 155 Projects;
  - their 175 active, 396 archived and 0 snoozed conversations;
  - all 121 list hashes;
  - all 17 Areas' mail markers.
- A Project's conversations now open in a median of 282 ms through the CLI, against 752 ms before.
- `readCorrespondence` parses with Inbox Zero's own schema.
- Catalog status shows the conversations imported, nothing awaiting Obsidian or held, and no warnings logged since the reload.
- The 542 vault files were unchanged by checksum seven minutes after the reload, across two 5-minute version checks and the scheduled passes between them.

No GTD page or read tool still calls the vault to show anything.

