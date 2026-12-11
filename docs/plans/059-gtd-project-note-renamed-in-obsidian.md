# 059 — Renaming a Project's note in Obsidian renames the Project

**Status** · Delivered and running on local-path BB.

The owner's direction: "When I rename a Project's note in Obsidian, the Project is renamed in GTD, so I can name things from either place."

Before this slice, GTD moved a renamed Project note back to the Project's name the next time it looked, with no notice: the owner's rename was silently undone. Now the note's name is the Project's name. GTD takes a rename in through its own rename operation, keeps everything attached to the Project, and brings its folder of supplementary notes along. Where it cannot use the name as given, it says so: a name another Project has gets a number, and a name GTD cannot hold is shown with what clears it.

Not in this slice: notes moved between status folders, new Project notes, the Relationships table and new Area notes are still not taken in, and Area and People notes are renamed as before. Tools, RPC, CLI and pages are unchanged; the out-of-step view has new words, and `gtd_read_in_step`'s description names name edits among the replaced edits it lists.

## Decisions

The rules agreed with the owner, with his answers to the examples put to him.

1. **The note's name is the Project's name.** It shows on every page, list and tool, and the note stays where he put it.
   - Everything attached stays attached, followed by ID: Actions, Area, defer date, linked threads, correspondence and Relationships.
   - Changing only letter case is a rename.
   - A Project's own earlier names stay free for itself: renaming a note back to a name that Project had before gets no number.
2. **The folder of supplementary notes follows the note.** Renaming the note renames the folder beside it to match.
   - Renaming only the folder does nothing: GTD does not rename it back, does not rename the Project and shows nothing.
   - A folder renamed to a different name stops being that Project's folder. GTD never moves or renames it again, and nothing is shown.
   - A folder beside the note whose name differs from the note's only in letter case is still its folder, and the catalog check does not count it as out of place.
3. **A name another Project already has gets a number, and Obsidian is brought into line:** the note and its folder are renamed to match.
   - The number is " N", starting at 2, the lowest not taken.
   - "Taken" means any Project in any status, compared without regard to letter case, and any name another Project's note had before.
   - A name ending in a number is a whole name: "Plan 2027" becomes "Plan 2027 2".
   - The number goes on the Project just renamed, never on the older one, even when the older one is Active too.
4. **When the note and GTD both rename the Project, the change that reached GTD later wins,** measured as in plan 058. When GTD's rename is later, the note and folder are renamed to GTD's name, and the note's name is logged (counts only) and listed in the out-of-step view for seven days with the new `name` field word.
5. **A copy is not a rename.** Two notes with the Project's ID are held as before, and nothing is renamed until one is gone.
6. **A name that differed before GTD took in renames waits.** At the first start, a note whose name differs from its Project's is shown with words and both sides are left alone, until the note is renamed in Obsidian or the Project is renamed in GTD. The owner's data had no such note.
7. **A name GTD cannot hold is held,** with plain words saying what clears it: a name with a character GTD does not allow, or one too long once GTD adds a number.
8. **A rename and a move in one go:** the rename is taken in and the move is undone, as for any status-folder move today.
9. **Old copies: no guard.** Recorded under known gaps.

### Words

- `note_differs_name`: "The project note's name differed from the project's name in GTD before GTD took in renamed notes. GTD keeps its own name and leaves the note's name as it is until the note is renamed in Obsidian or the project is renamed in GTD."
- `name_unusable`: "The project note's name has a character GTD does not allow in a project name, such as # or [ ], or is too long once GTD adds a number. GTD keeps the project's name and leaves the note's name as it is until the note is renamed in Obsidian or the project is renamed in GTD."
- The `name` field of a replaced edit: "GTD renamed the project note from *name* back to the project's name, because its own rename came later. To keep that name, rename the project to it in GTD."

## How it works

- **Baseline.** Plan 058's per-field table gains a third field, `name`: the name GTD last wrote to the note or took in from it. It is seeded at start from each Project's title, and the per-minute listing adopts each note whose name already matches.
- **Spotting a rename.** The per-minute listing compares each note's name with its baseline. A note found by its ID alone, whose name differs, has its Project marked for projection in that same minute. The TODO audit's rotation remains the backstop.
- **Taking it in.** The projector finds the note by ID under the owner's lock, decides as in plan 058 and re-reads the note. It then renames the Project through GTD's rename operation ([ADR 0014](../adrs/0014-one-operation-every-front-door.md)) as an `obsidian:` change, deciding again inside that transaction. Numbering and the name's path are checked in the same place.
- **Folder.** The folder beside the path GTD last knew moves with the note. A folder beside the note's new name counts as its own only when no other Project has, or had, that name there.
- **Later wins.** A GTD rename counts as later when it came after GTD last saw the note showing the name it expected. Each time the projector reads the note still showing GTD's last name, GTD records that it has seen the note at that point.

## Scenarios

`features/note-names.feature`, written first and failing, then passing, one `Rule:` per rule:

- **The note's name is the Project's name:** a rename, which keeps its Actions, Area, defer date and linked thread; a change of letter case only; renames anywhere in a long list, each taken in at the next minute's look; a note GTD renamed itself is not taken back; looking again changes nothing.
- **A Project's folder of supplementary notes follows its note:** the folder is renamed with the note; renaming only the folder changes nothing (to another name, or to another letter case); a folder renamed to another name is left alone by GTD's own later rename; two notes trading a name each keep their own Project's folder; a note renamed and moved to Done in one go keeps its new name and goes back to Active with its folder.
- **A name another Project already has gets a number:**
  - a Done Project's name gets "2", with the note and folder renamed and the Done Project untouched;
  - "3" when "2" is taken;
  - letter case is ignored;
  - "Plan 2027" becomes "Plan 2027 2";
  - the number goes on the Project just renamed when the older one is Active too;
  - another Project's earlier name gets a number, and a Project's own earlier name does not.
- **The later change wins:** a GTD rename after the note's rename stands in both, is logged and listed; a note renamed after a GTD rename Obsidian refused to make keeps the note's name; a GTD rename still waiting to be written at the first start is written.
- **A difference from before waits:** it is shown and logged once; renaming the note afterwards renames the Project; renaming in GTD afterwards renames the note.
- **A name GTD cannot hold:** "Passport #2" is held with its words, and renaming the note again takes the new name in.
- **A copy is not a rename:** a duplicate renames nothing, and deleting the copy leaves everything as it was.

The scenarios that check GTD's log lines also check that no line holds a name or a path. Unit tests pin the name decision table, the numbering, a take-in decided again after a rename in GTD, a refused rename seen, a name GTD gave never listed, and the words.

### Expectations changed, and why

None of the existing assertions changed meaning:

- The test stand-in for Obsidian can now refuse to move notes, and a pass that waits while Obsidian refuses property writes also waits while it refuses moves.
- The unit tests' fixtures for plan 058's take-in gain the new ports and a name baseline, and each listed note now has a path, because the per-minute listing now reads it.
- The rendered review's out-of-step states gain the two name notices and a replaced name, so their counts go from 10 to 12 and from 3 to 4.

## What stayed the same

Compared with the live build, by capturing every registration in a fake host:

- `gtd_read_in_step`'s description now says "Area, defer date and name edits" where it said "Area and defer date edits".
- Everything else is byte-identical: the other agent tools (48 in all, with names, schemas, descriptions and order), the RPC methods and contract (48), the CLI's 17 commands and every help text, schedules, services and the offline classification table (98 lines).

## Trial on copies

The final build ran in a fake host over fresh copies of the owner's GTD database and of the vault's Areas, Projects, People and Contexts folders. The build before ran over the same copies for comparison. Each ran two full rotations of the TODO audit, with every minute's listing:

- **156 Project notes,** every name the same as its Project's. The first look adopted all 156 names: 0 held, 0 renamed, no vault file or folder changed, nothing listed as replaced, no log line, and the out-of-step view agrees.
- **A second rotation** changes nothing.
- **A control** renamed one note in the in-memory copy. The next minute took that one rename in, logged it once and wrote nothing to the vault.
- **The build before** changed nothing either, and agreed the same way.

## Speed

A rename is taken in within about 2 minutes of reaching the server's copy of the vault and Obsidian's metadata cache: up to a minute for the next listing, then the projection it wakes. The rotation of every note, about 12 minutes, is the backstop.

## Inbox Zero

Inbox Zero's own tests, run unedited against this build and the build before: 6 scenarios and 37 steps, and 72 node tests, passed in both.

## Size

Non-test GTD source is 17,161 lines, against 16,978 at the slice's base (+183), counted as in plan 058:

- **New behaviour: +172.** The name decision, numbering, take-in and its re-check, the projector's handling of the name and folder, the hold join in the out-of-step view, the catalog check's letter-case folder, and the words.
- **Port declarations and wiring: +11.** The baseline store's name field, its record of names GTD gave and its seeding, the exported title key, and their wiring in `server/compose.ts`.
- **Everything else: 0.** One sentence of a tool description changed.

## Known gaps

- **Old copies are not guarded against.** A note that comes back under an earlier name, from a device that was offline or a sync that recreates a deleted file, is taken in as the owner's rename. That includes a copy whose name differs only in letter case, from a file system that ignores case. Duplicating a note and then deleting the original, instead of the copy, renames the Project to the copy's name.
- **A note renamed to start with "." or to more than 240 characters** is hidden from Obsidian or not followed, so GTD shows its usual notice that the note is missing, not words about the name.
- **A folder renamed to a different name stops being the Project's.** GTD never moves or renames it again, and nothing is shown.
- **A folder already sitting at the new name** blocks the move. The old folder stays where it was, and the note is held as before.
- **A numbered name that is too long** is held.
- **"Later" is the order in which changes reached GTD,** as in plan 058. A rename from a device that syncs late wins over a GTD rename made after it.

## Review

One independent, read-only review of the slice's code before going live. Six findings:

1. **A rename in GTD made while the note was being read could be overwritten** by the take-in, with nothing listed. Fixed: the take-in decides again inside its transaction, and a rename in GTD meanwhile stops it, so the next pass applies the later change. A unit test covers it.
2. **Two notes trading a name could leave one Project's folder behind and give it to the other.** Fixed:
   - The folder beside the path GTD last knew moves with its Project, even when another note now sits there.
   - A folder beside a note's new name is the note's own only when no other Project has, or had, that name there.
   - A scenario covers the trade and fails without the fix.
3. **An old copy under an earlier name is taken in as a rename.** Agreed known gap (decision 9); recorded above.
4. **"Later wins" could favour GTD** when GTD's rename was refused by Obsidian and the owner renamed the note before GTD's next look. Fixed: each time the projector reads the note still showing GTD's last name, it records that it has seen the note at that point. A unit test covers it.
5. **A letter-case difference coming back from a case-blind file system renames the Project.** Part of the agreed old-copy gap; recorded above.
6. **Minor:**
   - A name with trailing spaces was stored untrimmed. Fixed.
   - The words for a numbered name that is too long spoke only of characters. Reworded.
   - A name GTD itself gave, left on the note after a move that did happen, could be listed as the owner's. Fixed: a name GTD gave is never listed.

The reviewer found nothing in the other categories:

- no ping-pong and no number that keeps growing;
- no older Project given the number;
- no folder moved when only the folder was renamed;
- no half-synced rename taken in, since a missing note, a note without an ID and two notes with one ID are each held or ignored;
- no broken link, since moves go through Obsidian's own rename, which updates links, and earlier paths stay recorded as the Project's;
- no merge into an existing folder.

## Go-live

Went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. The live build was byte-identical to the one compared, tried and rendered.

Before the reload:
- no Inbox Zero review was running, and GTD had made no change for about four hours and logged nothing for over an hour;
- the GTD database was backed up and checked, and the vault's Areas, Projects, People and Contexts folders were checksummed;
- the catalog status, the catalog check and the out-of-step view were saved: in step, no holds, nothing waiting to be written, nothing listed;
- counts on fresh copies, just before: 156 notes, every name the same as its Project's, nothing pending or failed, no duplicates.

After the reload, by reads only, over one full rotation:
- all 156 names were adopted, with nothing held, renamed, dropped or listed, and no Project's title, status or path changed;
- no vault file or folder changed;
- the out-of-step view agrees, and the catalog check reports 156 Projects with no problems;
- every job that runs on its own ran, none overdue;
- GTD logged two information lines, once each, and no warnings;
- a fresh agent session was offered the same 48 GTD tools, with `gtd_read_in_step`'s new description sentence.
