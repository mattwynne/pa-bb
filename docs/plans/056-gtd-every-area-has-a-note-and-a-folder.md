# 056 — Every Area has a note and a folder

**Status** · 18a built, reviewed and tried on copies; going live. 18b (folders) to follow. Amends [037](037-gtd-areas-saved-in-gtd.md)'s decision that GTD never creates an Area note.

The owner's rule is that an Area has a note *and* a folder. GTD holds every Area in its own catalog ([037](037-gtd-areas-saved-in-gtd.md)), so GTD's projector is the one to make what is missing:

- a top-level Area that is only a folder gets its landing note, with its ID, its TODO section and its Actions (18a);
- an Area that is only a note gets its companion folder (18b);
- a new Area gets both (18b).

Each is made once and never forced back. Nothing is written over anything, the folder's contents belong to the owner, and no placeholder file is made. Nothing new appears on the Area page: what is held shows in the existing out-of-step view.

## Decisions

1. **Created once.** GTD makes an Area's landing note once. A note the owner later removes is not made again; the Area waits as any Area whose note has gone does (`note_missing`).
2. **Never over anything.** Where another note or folder already has the name, or another Area once held it, GTD makes nothing and holds `destination_occupied`.
3. **A note already there with the Area's own ID is its note.** A folder-only Area that finds a note at its reserved name carrying its ID adopts it: GTD records the path, the Area is no longer only a folder, and its Actions are bound to the note. The name is compared as GTD compares paths, so a difference of letter case alone is the same name. Nothing is created.
4. **On adoption, GTD's Actions are the truth, and the note keeps every line.** A task line with the words of an Action GTD holds is that Action, and takes GTD's tick and contexts: the note could not be edited while GTD held the Area without it, so GTD is the later record. A task line GTD does not hold today becomes a new Action, as an edit made in Obsidian is ([044](044-gtd-todo-edit-taken-in.md)), even one with the words of an Action deleted in GTD; the owner can delete it again. Adoption never holds for a line and never removes one. GTD logs the counts, never the text: `GTD ownership stage=bind outcome=taken_in matched=… rewritten=… new=…`.
5. **On adoption, the note's Standard is taken in.** GTD holds no Standard for a folder-only Area; the note's Standard becomes the Area's through the existing Standards take-in. GTD never writes an empty Standard or removes the section.
6. **An unresolved sync conflict holds, in words the owner can act on.** When Obsidian has an unresolved sync conflict on the reserved name, GTD makes nothing and holds `conflict`: "Obsidian has an unresolved sync conflict on the Area note. GTD keeps its own copy and leaves the note alone until the conflict is resolved in Obsidian." GTD reads the name first, so no refused create is sent each pass. Obsidian also refuses a create where a file already is, with the same reason; GTD reads the name again after such a refusal and holds `destination_occupied` when a note is there.
7. **An Area whose folder has gone gets no note.** It holds `folder_missing`: "The Area's folder is missing in Obsidian. GTD keeps the Area and makes its note beside the folder if the folder returns."
8. **A standing hold is looked at again only when the Areas folder changes, or hourly.** A landing held for something only the owner can change in Obsidian (`conflict`, `destination_occupied`, `duplicate_id`, `folder_missing`) is looked at after a start, whenever GTD's listing of the Areas folder changes, and once an hour for a change the listing does not show, not each minute. The same Areas held for the same reasons are logged once, when the hold starts, and the pass that clears it logs as any other. Obsidian is asked about the name only on those looks; it logs its own two warnings for each. Resolving a sync conflict puts the note at the name, which changes the listing, so the note is taken on the next pass.
9. **Another note declaring the Area's ID holds `duplicate_id`.** GTD does not make a second note with that ID.
10. **An Area note keeps a name that differs only in letter case.** As for a Project, GTD does not rename an Area note whose name differs from the Area's title only in letter case. An adopted note named in another case keeps its name, and so does a note whose Area is renamed by letter case only.
11. **Obsidian-created Areas are not adopted, and nothing is renamed, moved, merged or deleted.** This slice only creates.

## 18a — the landing note

The Area projection, inside the existing projection pass and under the Area's Action-owner hold, lands each top-level Area that is only a folder:

1. List the Areas folder. If the folder has gone, hold `folder_missing`.
2. If a note at the reserved name declares this Area's ID, take it as made.
3. If another note declares the ID, hold `duplicate_id`. If anything else has the name, or another Area once held it, hold `destination_occupied`.
4. Read the reserved name. An unresolved sync conflict holds `conflict`; a note the listing missed holds `destination_occupied`.
5. Otherwise create the note with only its ID in the frontmatter.
6. Record the note's path, which ends the Area being only a folder, and bind its Action owner. Binding takes in the note's task lines (decision 4); the existing delivery then writes GTD's Actions to the TODO section.

A child Area recorded by filing is now marked for the projection once, which checks its note and changes nothing.

The same binding serves every note GTD makes for an owner it alone holds, including a new Project's note. Before this slice, task lines already in such a note when GTD bound to it stopped delivery with "a fault in GTD"; they are now taken in.

### Scenarios

Written first and failing, then passing:

- An Area that is only a folder gets its note, and nothing in the folder changes; a second pass changes nothing.
- A Project filed in such an Area keeps its link to the folder; a new Project links to the note.
- Nothing is made over a note without an ID, a note with another Area's ID, a name another Area once held, another note with the Area's ID (`duplicate_id`), or a name with an unresolved sync conflict (`conflict`).
- A note with the Area's ID at the reserved name, differing only in letter case, becomes its note and keeps its name when the Area is projected again.
- A note with the Area's ID at a name another Area once held is not adopted (`destination_occupied`).
- The note is made once Obsidian is back; a create Obsidian could not confirm is found by its ID and not made twice; a note GTD made and the owner then deleted is not made again; an Area whose folder has gone gets no note.
- In an installation: the Actions appear in GTD's order once Obsidian takes new notes, with the out-of-step words while it refuses; the owner's TODO edits in the new note are taken in and a saved Standard reaches it.
- In an installation: an Area whose note is held in a sync conflict shows the conflict words; once the conflict is resolved the note is adopted unchanged, nothing is created and its Standard is taken in.
- In an installation: a task line GTD does not hold is taken in as a new Action, and GTD writes its own Actions as it holds them. GTD logs the counts.
- In an installation: an Area note held because another note has its name is taken within the hour once the owner adds the Area's ID to that note, which the Areas listing does not show. Without the hourly look, this scenario fails.
- In an installation: an Area note held by a sync conflict is not looked at again for five minute checks, with nothing logged about the projection and no create asked for; once the conflict is resolved, the next check takes the note and logs one `complete` line. With every check looking again, this scenario fails.

### Expectations changed, and why

- **`upgrade.feature`, the first projection after the upgrade:** the folder Area now gets its landing note with 0 Actions, beside each People note's ID. Before, the first projection made nothing for it.
- **`upgrade.feature`, Plan 037's held Area:** its note is now made with its 2 held Actions. This is the case where the note had gone before the Area import; see [Known gaps](#known-gaps).
- **`upgrade.feature`, roles:** the Area that was only a folder now has its note and no roles.
- **`people-upgrade.ts`:** the same first projection, from the People side.
- **`actions.test.ts`, `standard-doors.test.ts`, `thread-doors.test.ts`:** each relies on an Area staying only a folder, so its stand-in Obsidian refuses new notes.
- **`hold-words.test.ts`:** pins the new and changed words.
- **No expectation changed for letter case:** no scenario renamed an Area by letter case only.
- **The `area_unresolved` words** now say "has no note or folder in Obsidian"; an Area that is only a folder is not unresolved.

## What stayed the same

Compared with the build before the slice, by capturing every registration in a fake host: the agent tools (names, schemas, descriptions, order), the RPC methods and contract, the CLI's commands and options and every help text, schedules, services, mention providers, settings and the agent configuration are identical. The startup trace is identical with handlers compared as a set, and the offline classification table is identical: 101 entries, plus 17 CLI rows.

## Trial on copies

Each build was tried on fresh copies of the owner's database and the vault's Areas, Projects, People and Contexts folders, with the real Obsidian plugin writing only into the copy, through one full audit rotation and then a second.

- **The vault as it is.** The owner's folder-only Area's note exists only as two sync-conflict copies. The final build created nothing, changed no file and sent no create; the Area holds `conflict` and the out-of-step view shows that one hold. A second rotation changed nothing. With the follow-up below, a full rotation of 13 passes logged one `held` warning and asked Obsidian about the name once.
- **The conflict resolved after a rotation, in the copy only.** The next pass saw the Areas listing change, adopted the note, logged the binding and one `complete` line, and wrote nothing; the out-of-step view then agreed.
- **The conflict resolved, in the copy only.** Standing in for the owner, the later conflict copy was copied to the note's name and both copies were removed. The final build created 0 notes and adopted 1. No file or folder changed and nothing was written. The note has 55 lines and six headings including TODO. Its 8 task lines equal GTD's 8 Actions in order and in done state, and it has no task line GTD does not hold. Its one-line Standard was taken in. A second rotation changed nothing, and the out-of-step view agrees with no holds.

## Inbox Zero

Inbox Zero's own tests were run unedited against this build and the build before: typecheck clean, 6 scenarios and 37 steps, 72 node tests passed, in both. Its iCloud sync rehearsal no longer exists: an unrelated owner change to Inbox Zero's review removed it before this slice's base, so it could not run on either build. Each run used a short temporary folder, removed afterwards.

## Size

Non-test GTD source is 15,588 lines, against 15,483 at the slice's base (+105), counted as `.ts` and `.tsx` under `plugins/gtd` outside `test/` and `features/`:

- **New behaviour: +103.** Landing and adoption in the Area projection, the store's landing record and one-time pending mark, binding that takes in a note's task lines and logs its counts, telling a sync conflict from an existing note on a refused create, keeping a name that differs only in letter case, the words for `folder_missing`, and looking at a held landing again only when the Areas listing changes or hourly, logging a standing hold once.
- **Port declarations and wiring: +2.** The `attach` declaration on the projector's owners port; the wiring in `server/sync.ts` is the same line.
- **Everything else: 0.**

## Sync conflicts elsewhere in GTD

A read-only survey found where GTD still shows a sync conflict on a note as a note that is missing, unreadable or unavailable. The projection and the TODO audit already hold `conflict`. Not changed in this slice:

- **Standards and conversations take-ins** count a conflicted note as "could not be read" and record nothing on the Area or Project; their imports report "Obsidian is not available".
- **People** reads do not ask Obsidian to check for a conflict, so the note's own file is taken in; a People note left only as conflict copies shows as missing.
- **The out-of-step view's "gone"** and everything driven by the folder listing: Obsidian's listing does not show a note left only as conflict copies, so it shows as missing, and its `conflict` hold is hidden behind "gone".

These move to 18b, where the Obsidian plugin changes anyway: the two take-ins will hold with the `conflict` words, and Obsidian will report conflicted paths so the listing and the out-of-step view can tell a conflict from a missing note. People stays a known gap.

## 18b — folders

Not yet built. Agreed:

- A note-only Area, and a new Area, get their companion folder beside the note, once; a new column records that it was made. A folder the owner deletes is never made again, even on a rename, and is not held.
- A child Area gets its folder beside the child's note.
- The Obsidian plugin gains a folder create that only GTD may call, with no tool or panel control and no names or paths in its logs. Where Obsidian lacks it, GTD holds in words and never fails.
- The Standards and conversations take-ins hold an unresolved sync conflict as `conflict`, and Obsidian's listing reports conflicted paths so the out-of-step view can tell a conflict from a missing note ([Sync conflicts elsewhere in GTD](#sync-conflicts-elsewhere-in-gtd)).
- The Obsidian plugin is reloaded only on the owner's word.

## Known gaps

- **A note that had gone before the Area import is made again, by choice.** Plan 037 kept an Area's Actions when its note had gone before GTD held Areas; 18a makes that note, with its Actions, because every Area has a note. A note the owner removes after GTD made it is not made again.
- **A line that differs from one of GTD's Actions only in letter case becomes a second Action** on adoption, and GTD then writes its own line too, so the note shows both.
- **A held landing can wait up to an hour.** A change Obsidian's listing of the Areas folder does not show, such as an ID added to an existing note, is looked at within the hour. Each hourly look at a sync conflict leaves two warnings in Obsidian's log.
- **A note without an ID at the reserved name is not adopted.** It holds `destination_occupied`; the owner can add the Area's ID or rename it.
- **A child Area that is only a folder** (from the import, where a Project linked to a nested folder) and whose parent Area is then renamed is held each pass. None exists on the owner's installation.
- **A restart between creating the note and recording it,** with the owner deleting the note in between, makes it once more.
- **An Areas folder that is or contains the Projects folder** would land notes for its status folders. GTD does not refuse that setting.
- **Sync conflicts elsewhere in GTD,** [as listed](#sync-conflicts-elsewhere-in-gtd).

## Review

An independent read-only review read the change twice: the landing note, then adoption, the binding and the conflict holds. It found no way for GTD to write over, move or merge into a note or folder, or to touch anything inside the folder. What it found, and what was done:

- **Task lines typed into a new note before GTD bound to it stopped delivery** as "a fault in GTD". Binding now takes them in (decision 4).
- **A folder that had gone was reported as a missing note.** It now holds `folder_missing` with its own words.
- **A note with the Area's ID in another letter case was not adopted,** and the advice told the owner to give up their own note. It is now adopted, and keeps its name when the Area is projected again (decision 10).
- **Paths were compared exactly in two checks,** so a Unicode or letter-case difference could hold GTD's own note. They are compared as GTD compares paths.
- **Another note declaring the Area's ID was reported as an occupied name.** It holds `duplicate_id`.
- **Adoption skipped the check that another Area once held the name.** It no longer does.
- **A create Obsidian refused because a file was there would have read as a sync conflict.** GTD reads the name again first.
- **On adoption, a matched line's tick and contexts take GTD's values, and a line with the words of an Action deleted in GTD becomes a new Action.** Both are chosen behaviour (decision 4), now logged as counts.
- **A note that had gone before the Area import is made again,** and the rest of the [known gaps](#known-gaps) are recorded there.

A third, short review read the follow-up that looks at a held landing again only when the Areas folder changes:

- **A fix the listing does not show** (an ID added to or removed from a note, a conflict resolved without a path changing) would have waited until GTD restarted. A held landing is now also looked at hourly.
- **A pass cut short by its time limit** could have counted as having looked. It no longer does.
- **A listing change during a running pass** waited for the next minute. It now runs another pass straight after.
- **A new hold on another Area with the same reason** would not have been logged. A standing hold is now the same Areas held for the same reasons.

## Rendered review

No page changed in this slice: no panel source changed. The default rendered run was made in a disposable BB with synthetic data, at 1280 and 390 px, on the build before the slice and the build after, with the same review script, which now also captures the page of an Area that is only a folder. Both builds passed with the same check lines. The folder-only Area page reads the same on both builds at both widths; of 206 screenshots, 117 differ in pixels, as in earlier slices' paired runs, from toasts, fades and generated IDs.

The out-of-step view's new words are pinned by the hold-words test and the installation scenarios, not by the rendered run, which answers the view from fixtures. `person-avatar` and `flow-history` show no screen this slice touches and were not run. `native-refresh` needs Obsidian Desktop and cannot run here.

## Go-live

**18a** went live on the owner's word in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. GTD had written nothing for 15 minutes before; the database and checksums of the Areas, Projects, People and Contexts folders were backed up. After the reload, reads only: no vault file or folder changed, nothing was written or created, the out-of-step view showed the one expected hold (`conflict`) on the folder-only Area, all 323 Project, Area and person pages were identical, and every job ran with none overdue.

The live logs showed one difference from before: while the hold stood, GTD logged a `held` warning each minute and Obsidian two warnings for GTD's read of the name. A follow-up the same day looks at a held landing again only when the Areas folder changes, or hourly, and logs a standing hold once (decision 8).
