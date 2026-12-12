# 049 — Inbox Zero's correspondence rehearsal checks what happens now

**Status** · Delivered. Test code only; nothing to reload. Follows up [048](048-gtd-actions-and-plugin-requests-one-operation.md#inbox-zero-s-correspondence-rehearsal).

## Why

The iCloud sync rehearsal "approved project correspondence" in [`plugins/inbox-zero/test/review.test.mjs`](../../plugins/inbox-zero/test/review.test.mjs) had failed in all three of its cases since [041](041-gtd-project-conversations-read-gtd-data.md). It still asserted the write path used before 041: Obsidian's `addSectionLink` saving the link under the review's operation ID, and refusing that save when the note had just been edited. Since 041, GTD commits the conversation in its own store, answers, and then writes the note's sections through its projection.

## What the rehearsal asserts now

It runs the real GTD, Obsidian and iCloud plugins over a disposable mirror and a synthetic vault.

**In every case:**
- GTD answers `added` for the review's operation ID.
- GTD's own reads show the conversation under the Project. `readCorrespondence` returns exactly that one link, and `inspectReviewCorrespondence` returns `linked`.
- While Inbox Zero's read-back is held, the review is still applying and nothing is archived.
- Nothing goes through Obsidian's `addSectionLink`.
- GTD writes the note's "Active conversations" section through `writeNoteSection`, against the version it read. Obsidian's receipt for that write matches the note, and its previous hash is the note GTD wrote over.
- The note is what it was plus the new section.
- GTD's catalog shows nothing awaiting Obsidian and nothing held.
- The review finishes Done and the mail is archived once. Inbox Zero's GTD calls are exactly a read, the add and the read-back, with no receipt inspection.
- A repeated delivery under the review's operation ID gets GTD's first answer, so GTD recorded the outcome under that ID.
- A later scheduled pass writes nothing more: one write, or two after a refusal.
- Neither GTD's, Obsidian's and iCloud's logs nor the review's diagnostics contain the subject, the link, the message ID or the Project's name.

**Ordinary scan and idle:** the note is written by the projection the change itself wakes, before Inbox Zero's read-back is released, with no scheduled pass. During a held ordinary scan the mirror stays writable throughout.

**Changed before write:** the case makes the owner's edit in the window between GTD's read of the note and Obsidian's receipt of GTD's write. The edit is a line added to the note body, outside the conversation sections. It arrives as it does in use, from another device through iCloud: it is written to the iCloud copy and brought down by an ordinary scan. The case asserts that:
- GTD's first write was made against the unedited note;
- the mirror is writable at that moment, so the note's change is the only reason Obsidian can refuse;
- Obsidian refuses it, and GTD holds the list as `save_refused`;
- the note is exactly the owner's edit;
- GTD still holds the conversation;
- the review finishes Done and archives the mail, without waiting for the note.

GTD's next scheduled pass then writes the note against the owner's version. The owner's line and the link are both kept, and the hold clears. Through that pass the finished review stays finished, with no further GTD call and no second archive.

## What it no longer asserts

- A save through `addSectionLink`, and Obsidian's receipt under the review's operation ID. GTD writes the note under its own operation IDs; the receipt checks now apply to GTD's write.
- That a note edited just before the save makes GTD refuse the add (`not_saved`, reason `changed`), leaving the review needing the owner with the mail not archived. GTD no longer touches the note while adding, so an edit cannot make it refuse.
- The fixture option `rejectBeforeWrite`, which made the edit inside the `addSectionLink` hook. It is removed from the iCloud plugin's [`review-sync-fixture.mjs`](../../plugins/icloud/test/review-sync-fixture.mjs), whose `logs()` now covers GTD, Obsidian and iCloud.

## Each case can fail

Each fault below was injected into a disposable copy and was not committed. Each one turned its case red at the step named.

| Fault | Fails at |
| --- | --- |
| GTD answers `added` and records nothing | GTD's own read, in all three cases |
| GTD's projection never writes the note | "GTD wrote the Project note" (ordinary scan, idle); waiting for the hold (changed before write) |
| Something writes through `addSectionLink` | "nothing goes through `addSectionLink`", in all three cases |
| The owner's edit is not made | waiting for the `save_refused` hold |
| The scheduled pass is not run | waiting for the hold to clear |
| The owner's edit is lost before the pass | GTD's second write not being made against the owner's version |
| GTD records the add under another operation ID but answers with the review's | the repeated delivery's answer, in all three cases |

Neither GTD nor Obsidian has a write that replaces a whole note: GTD writes sections and Obsidian checks the version first. The last fault was therefore made by restoring the unedited note before the pass.

## Not covered

- **An owner's edit inside the conversation sections in the same window.** GTD holds the list as `conversations_edited` and overwrites nothing until the note and GTD agree. GTD's own [`correspondence.feature`](../../plugins/gtd/features/correspondence.feature) covers that hold. From Inbox Zero's side it is the same seam, because the review depends on GTD's answer, not on the note.
- **The three legacy-mode rehearsals:** correspondence, durable GTD commands, and the archive waiting for the GTD chain. They stay skipped, because GTD imports its catalog only with direct mirror access. Without the skip, all three fail during setup, with GTD's import waiting. They cannot run without a product change. They are candidates for removal, which needs the owner to decide whether the mode without direct mirror access is still supported. One assertion that only those runs would execute still names the review's operation ID as the legacy commit; it was left as it was.

- **2026-12-12 (Vancouver time): GTD's stand-in Obsidian is now checked against the real Obsidian plugin.** Every GTD proof since this plan has run against GTD's stand-in for the Obsidian plugin, which nothing checked. [070](070-gtd-stand-in-obsidian-checked.md) adds that check to GTD's suite, and records what remains unchecked.

## Counts

Inbox Zero, before and after: 6 scenarios with 47 steps, and 152 node tests passed with 6 skipped. The sync rehearsal went from 5 passed, 4 failed and 3 skipped to 9 passed, 0 failed and 3 skipped. It passed the same way in five repeated runs. The iCloud plugin's suite passed with the fixture change.
