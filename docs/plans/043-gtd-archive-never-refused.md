# 043 — Archiving a conversation is never refused

**Status** · Delivered and running on local-path BB. Continues [041](041-gtd-project-conversations-read-gtd-data.md) under [ADR 0012](../adrs/0012-note-shows-part-of-a-gtd-list.md).

## Owner decisions

1. **Archived has no limit in GTD.** Archiving, or adding a conversation as archived, is never refused for room. Active and Snoozed keep their limit of 40 together, and Active keeps room for the snoozed ones, as before. Returning an archived conversation to a full Active list is still refused.
2. **The words say what is still true.** A refusal for room says Active is full, on the page and in the tools.
3. **The note shows the newest archived conversations.** At most 40, and fewer when GTD's lines for them would pass 15,000 characters. Obsidian reads and writes a section of at most 16,000; the rest leaves room for lines the owner wrote a little longer. The others stay in GTD only. Active and Snoozed are written whole, as before.
4. **Only what the note showed can be taken out by it.** [ADR 0012](../adrs/0012-note-shows-part-of-a-gtd-list.md) records the rule.
5. **Pages and tools show Archived whole, newest first.** The page reveals it 40 at a time. Active and Snoozed keep their order.
6. **The page and the note differ in order.** The note keeps Archived oldest first, as it always has, so a note with 40 or fewer archived lines is unchanged byte for byte. The page, `readCorrespondence` and `gtd_list_correspondence` show Archived newest first.

## Outcome

The owner can archive a conversation during an email review whatever the Project's history. GTD keeps every archived conversation and shows them all. The Project note shows the most recently archived ones that fit, and nothing GTD holds is removed because the note does not show it.

## Design

- **The window.** `shownInNote` in [`domain/conversation-note.ts`](../../plugins/gtd/domain/conversation-note.ts) is the one rule for what the note shows: every active and snoozed conversation, and the newest archived ones up to 40 while their lines, as GTD writes them, total at most 15,000 characters. `bullet`, GTD's line for a conversation, moved there from `core/correspondence.ts` so the application uses it without depending on `core/`.
- **Order.** GTD keeps each list's order in `position`. Archiving moves a conversation to the end, so the end is the most recently archived. Imported lists keep the note's order. Obsidian's earlier link writers also added at the end, so the same holds unless the owner reordered lines by hand, which GTD cannot tell.
- **Projection.** The projector writes the window, compares the note with the window and with the baseline, and records the window as the baseline. A section that gains a conversation the note lists in another section is written last, so an interrupted move never lists one twice. An archived conversation coming into view from GTD alone is not listed anywhere yet, so it does not count as a gain. Without that rule, returning to Active a conversation the note shows, which also brings an older one into view, would write Active first.
- **Take-in.** When GTD has nothing waiting to write and the note was edited, the new list is:
  - every conversation GTD holds that neither the baseline nor the note shows, in its order, oldest;
  - then the note's lines as read.

  The baseline becomes what the note shows. If the window of the new list differs from the note, the list waits to be written, and the take-in wakes the projection at once. That is how a removed line lets an older conversation into the note, and how a note with more than the window is written back as the window.
- **What counts as GTD's own change.** An edit is held only when GTD has a change waiting that the note never showed: its list differs from what the baseline implies, the baseline's lines after the conversations the note did not show. Bringing an older archived conversation into view after a take-in is not such a change, so a second edit made before it is written is taken in too. Without archived conversations outside the note, this is the same rule as before.
- **Reading a section.** GTD's section parser no longer refuses more than 40 entries in a section. The check that Active and Snoozed together hold at most 40 stays. A section over 16,000 characters is still refused by Obsidian, and the list is held as `section_unreadable`.
- **Import.** The first import reads every line, writes nothing, and keeps a longer Archived section whole. The next change writes it as the window.
- **Contracts.** `projectCorrespondence.archived` has no maximum, so `readCorrespondence` and `refreshCorrespondence` return the whole list; past 40 they used to fail their own output check. `gtd_list_correspondence` takes any `offset`. Lists that carry only Active or Snoozed conversations keep their maximum of 40.
- **The page.** The Archived filter shows the newest 40 and a *Show older conversations (N more)* button. Each press shows 40 more and moves focus to the first conversation it showed. Mail is looked up for Active and Snoozed only, as before.
- **Consumers.** Area mail reads Active conversations only. Inbox Zero's read and its link check use the whole list and need no change.

## Not in this slice

- Changes to the Obsidian plugin or its limits, or to Inbox Zero.
- Changes to what Active and Snoozed hold or how snoozes return.
- A note line naming how many archived conversations are in GTD only. GTD's section reader accepts only conversation links.
- Splitting `server.ts` or the ownership adapter.

## Known gaps

- **The whole list in one reply.** `readCorrespondence` returns every archived conversation. At 200 it is about 30 KB, and it grows with the list.
- **An owner-written line longer than GTD's.** A shown line the owner wrote by hand keeps its text. If such lines run more than about 1,000 characters longer than GTD's lines in total, a full window can pass 16,000 characters, and the write is held as `section_refused`. Today's largest Archived section is 4,732 characters.
- **Active and Snoozed are written whole.** Forty long titles and links could pass 16,000 characters. Today the largest Active section is 2,465 characters and no Project has snoozed conversations.
- **Two conversations swapping sections** in one pending change can still leave one listed twice if a pass stops between saves, as in [041](041-gtd-project-conversations-read-gtd-data.md#known-gaps). One ordinary return to Active no longer can.
- **A second edit within seconds of a take-in.** If the owner edits the note again in the moments before the woken projection writes, the projection holds the list as `conversations_edited`. The next audit read of the note takes the edit in and clears the hold, within one audit rotation (about 11 minutes).
- **"Active is full" when attaching is shown at the top of the conversation list.** With a full Active list it is out of view beside the attach button. A screen reader announces it. This was already so for every attach message.
- **Order is newest first only as far as the stored order says.** Lists imported before this slice keep the order of their notes.

## Size

Non-test GTD source (`.ts`/`.tsx`) was 13,926 lines before this slice and 13,964 after (+38), against a budget of 80 and a cap of 130.

- **Added:**
  - the window and the moved line format (+18);
  - the page's reveal and focus (+8);
  - the take-in, GTD's own change and waking the projection (+7);
  - the projector (+4);
  - the tool's order and words (+2).
- **Removed:** the 40-entry cap in the section parser and the Archived maximum in the contract (−1 net in `core/correspondence.ts`).

## Acceptance

[`features/correspondence.feature`](../../plugins/gtd/features/correspondence.feature) runs against the in-memory and SQLite stores. Its `@vault` and `@installation` rules run on SQLite.

- **Changing:** archiving at 40 archived, and adding as archived while Active is full, both apply. Active is full at 40 with the snoozed ones counted, for an add and for a return from Archived.
- **`@vault` (the note shows the newest archived):**
  - the window holds the newest 40 and moves as conversations are archived;
  - a line removed from the window removes that conversation only, and an older one takes its place;
  - a line added is taken in, and the note is written back as the window;
  - a take-in never removes a conversation the note did not show;
  - returning a conversation the note does not show to Active leaves Archived as it was;
  - over 15,000 characters the note holds fewer, GTD holds all, and nothing is held;
  - a move of the window cut short between its two section saves is finished by the next pass;
  - a restart between a take-in and its write keeps the hidden ones;
  - when both changed, the list is held;
  - returning a conversation the note shows, cut short between its two saves, never lists it twice;
  - a second edit made before an older conversation comes into view is taken in too;
  - a note that comes to show GTD's change is GTD's own, not an edit.
- **The safety check.** After every step of every `@vault` scenario, a check fails if GTD lists a conversation twice, or if a conversation left GTD other than by the note dropping a line the baseline showed. GTD has no command that removes a conversation. With the old take-in put back, three scenarios fail on it.
- **`@installation`:**
  - a Project with 200 archived conversations, added through the agent tool, is listed whole and newest first by the page's RPC, Inbox Zero's read and the tool paged to its end;
  - Inbox Zero's check of the oldest finds it linked;
  - the Area marker is right;
  - the note shows the newest 40.
  - When Active is full, the agent is told so in those words.
- **Test doubles.** The synthetic vault refuses a section over 16,000 characters on read and on write, as Obsidian does.
- **The window.** [`test/conversation-note.test.ts`](../../plugins/gtd/test/conversation-note.test.ts) checks the 40 limit and the size boundary with line breaks counted.
- **UI.** A test in [`test/app.test.tsx`](../../plugins/gtd/test/app.test.tsx) reveals 90 archived conversations 40 at a time, newest first, with focus on the first shown and no mail lookups.

## Review

An independent read-only review found:

- the double listing on an interrupted return to Active;
- the hold on a second quick edit;
- owner-written lines that can pass the size limit (a known gap above).

It also found five added lines no scenario depended on. Each of the first two findings has a fix and a scenario that fails without it. So do three of those five lines: the window in the take-in's comparison, the archived add while Active is full, and the line-break count. The other two are the synthetic vault's 16,000-character refusals, kept to match Obsidian, and the page's words for a full Active list, which only the rendered review reaches. It found no reader that still stops at 40.

## Rendered review

The new `archived-window` mode of [`test/rendered-review.mjs`](../../plugins/gtd/test/rendered-review.mjs) runs in a disposable BB with synthetic data, at 1280 and 390 pixels.

- **Lists:** Archived lists of 3, 41 and 200 conversations, and a full Active list.
- **Keyboard:** the status filter is opened and changed, and each *Show older* button is reached by Tab and pressed with Enter. Focus is checked after each.
- **Screen reader:** the accessibility tree of the section is recorded for each list.
- **Layout:** no width overflows.
- **Full Active list:** attaching another conversation shows the words that Active is full as a status.

The `correspondence` and `area-mail` modes were run again and pass unchanged. The modes that need Obsidian Desktop (`native-refresh`) cannot start in the disposable environment and were not run.

## Done

The update is running in the owner's existing BB installation. Before the reload:

- the GTD database was backed up and checked;
- the vault's Areas, Projects, People and Contexts folders (542 files) were checksummed;
- every page's lists were captured as counts, states and private hashes;
- no Inbox Zero review was in progress.

A trial of the final build on fresh copies of the database and vault found that every one of the 92 Projects with conversations already shows its whole window: none has more than 33 archived. A full projection and take-in pass then changed no list, wrote nothing and changed no vault file, leaving 571 conversations with nothing waiting or held. On the copy only, one Project was then given 43 archived conversations. Its note showed the newest 40, the newest last. Deleting the oldest shown line took 42 into GTD, and the note was written back to 40. The page and the list tool showed all 42, newest first. No other file changed.

After the reload:

- Catalog status shows 571 conversations, nothing waiting for Obsidian and nothing held.
- Every page matched the capture: 155 Projects, 175 active, 396 archived and 0 snoozed conversations, with Archived compared in GTD's order. The list hashes only match because the reloaded code serves Archived newest first.
- After one full audit rotation, the in-step view agreed, with nothing held or waiting. Every scheduled check had run since the reload, and none was overdue.
- The 542 vault files were unchanged by checksum.
- No warnings were logged in the first rotation.

Three minutes after that check, the owner's vault changed one Project note and added two files beside it. The next audit held that note's actions with the reason *observation*: "The project note changed while GTD was updating it." The hold was still in place 13 minutes later. The conversations part of the note was not affected: its list, baseline and revision are as before the reload, and nothing is waiting. GTD made no request for that note, and this slice changed none of the action-ownership code. Its two log warnings, the action hold and a thread-suggestion helper timeout, are kinds GTD logged before the reload. The hold is reported to the parent for a separate investigation; going back would not change it.
