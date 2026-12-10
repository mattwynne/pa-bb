# 044 — A TODO edit made in Obsidian is taken in

**Status** · Delivered and running on local-path BB. Follows [042](042-gtd-offline-guarantee-and-in-step-view.md) and [043](043-gtd-archive-never-refused.md) under [ADR 0013](../adrs/0013-take-in-a-todo-edit-without-guessing.md).

## Why

After 043 went live, the owner edited one Project's TODO section on a device. GTD held that Project's actions with the reason *observation*: "The project note changed while GTD was updating it. GTD tries again shortly." It never tried again successfully. The note had not changed since the edit, and GTD's records showed nothing taken in.

## Cause

A consistent copy of the GTD database and of that note, run through GTD's own reconcile:

- GTD's baseline had 12 actions, and the note's TODO section had 12 lines.
- 9 lines matched an action by their words, with status, contexts and order unchanged.
- 3 old actions had no line, and 3 new lines had no action. The edit read as two lines rewritten in place, one removed and one added at the end.
- The reconcile refused this as an *ambiguous rename*. The audit held the actions as *observation* and rolled back, so the same refusal followed on every pass.

**Category:** an edit that changes more than one line at once. GTD refused any edit where some lines lost their words and new lines appeared, unless exactly one line changed in place. Of 172 notes GTD follows, 90 have at least one action and could reach this hold with one ordinary edit, such as removing one line and adding another elsewhere.

## Owner decisions

1. **An edit to a TODO section is the owner's.** GTD takes it in whenever it can read the section, for Projects and Areas.
2. **Where GTD cannot tell which old action became which new line, it does not guess.**
   - An old action with no line goes as a deleted line does.
   - An old action GTD has changed since the note last showed it is kept and written back once. If the owner then deletes its line, it is gone.
   - Each new line is a new action. Nothing is held.
3. **One line rewritten in place keeps its action**, as before, but only if GTD still has that action.
4. **A waiting GTD request is never applied to a different line.** A deletion an earlier GTD version left waiting, whose line has gone, settles as needing attention.
5. **Hold words are true.**
   - *observation* stays only where a later pass clears it: a note that changed between GTD's two reads, and a save Obsidian refused because the note changed.
   - A hold that waits for the owner says what the owner does, and what GTD does with the actions meanwhile: it shows its own and leaves the note alone.
   - A hold caused by a fault in GTD says so and logs a warning with its own category.

## Design

- **The rule.** `reconcileActions` ([`application/reconcile-actions.ts`](../../plugins/gtd/application/reconcile-actions.ts)) no longer returns *ambiguous rename*. Where lines lost their words and new lines appeared, beyond one rename in place:
  - an old action whose GTD values still equal the baseline is marked removed;
  - an old action GTD has changed is kept. It leaves the new baseline, so the projector writes it back, and a new line with its words binds to it;
  - new lines are allocated.

  The one-for-one rename applies only to an action that is still present.
- **The audit** ([`adapters/project-action-ownership.ts`](../../plugins/gtd/adapters/project-action-ownership.ts)). A legacy pending deletion whose line has gone, with new lines present, settles as `needs_attention` and the reconcile runs on. The other sites that never cleared get their own reasons.
- **TODO hold reasons.** Words are in [`domain/hold-words.ts`](../../plugins/gtd/domain/hold-words.ts), the same on the Project or Area page and in the Obsidian view.

  | Reason | Recorded when | Clears with the note unchanged | Words (Project) |
  | --- | --- | --- | --- |
  | `unavailable` | Obsidian does not answer | yes | Obsidian is not available. GTD tries again shortly. |
  | `inventory` | Obsidian lists the folder in part | yes | Obsidian could not list the whole folder. GTD tries again shortly. |
  | `legacy_pending` | an earlier GTD save is unsettled | yes | A change from before GTD kept its own projects is still being saved. GTD tries again once it is saved. |
  | `receipt` | a save is not yet confirmed | yes | GTD could not confirm Obsidian saved the actions. GTD checks again shortly. |
  | `observation` | the note changed between GTD's two reads, or while GTD saved | yes | The project note changed while GTD was updating it. GTD tries again shortly. |
  | `conflict` | Obsidian has a sync conflict | no | Obsidian has a sync conflict on the project note. GTD leaves the actions alone until the conflict is resolved in Obsidian. |
  | `scope` | GTD's vault access changed | no | GTD's access to this part of the vault has changed. GTD leaves the note alone until access is granted again. |
  | `binding` | the note's ID or place differs | no | The project note's ID or place in Obsidian does not match what GTD expects. GTD leaves the actions alone until they match again. |
  | `section` | the section cannot be read exactly, or GTD's change cannot be placed in it | no | GTD cannot read the actions in the project note exactly, for example because a task is empty, repeated, nested, quoted, very long or has a hidden character such as a tab. GTD shows its own actions and leaves the note alone until the TODO section is changed in Obsidian so that GTD can read it. |
  | `heading_missing` | the TODO heading has gone | no | The project note in Obsidian has no TODO heading. GTD shows its own actions and leaves the note alone until the heading is put back. |
  | `first_task` | Obsidian reads the first task differently from GTD | no | Obsidian reads the first action in the project note differently from GTD. GTD shows its own actions and leaves the note alone until that task is edited in Obsidian to be one plain task line. |
  | `duplicate_action` | a line repeats an action GTD has not yet written | no | A line in the project note has the same words as an action GTD has not yet written to the note. GTD shows its own actions and leaves the note alone until that line is changed or removed in Obsidian. |
  | `gtd_fault` | GTD's own records or rendering disagree | no | GTD cannot read the actions in the project note because of a fault in GTD, which is GTD's to fix. GTD shows its own actions and leaves the note alone. |

  `gtd_fault` covers:
  - the same note version read back with different text;
  - an inconsistent legacy baseline;
  - a failed legacy restore;
  - an invalid baseline;
  - GTD's own rendering failing to read back, or to keep its order.

  It is logged as `GTD ownership stage=sync outcome=held reason=gtd_fault`.

- **The page while a section is held.** The page and the in-step view list GTD's own actions. Where GTD cannot place them in the note's text, they are listed as plain task lines, one per action, so the page always loads.
- **A rename the note also changed.** A one-line rename ticked in the note stays done, and one moved in the note takes the note's place. A GTD addition the owner also added lower down takes the note's place.

## What hangs on an action's identity

What the owner sees after an edit GTD cannot match one for one:

- **Thread started from the action.** It keeps no action ID. It keeps the Project link and the action's text, and does not change. "In progress" not yet in the note keeps the action and writes it back. "In progress" already in the note goes with the line.
- **Project created from an action, and its restore.** Both work by line and list version, and the restore is a fresh add. A stale request is refused as changed.
- **Completion and undo.** Undo works by line and list version, and any note edit already makes it say "changed". A removed action never returns, because its identity never re-enters the baseline.
- **Inbox Zero's follow-up on an action it added.** If the action has been replaced, the follow-up needs attention, and Inbox Zero asks the owner to check GTD before archiving.
- **Page and list keys.** The changed rows re-render.

## Not in this slice

- Splitting `server.ts` or the ownership adapter.
- Changes to the Obsidian plugin.
- Changing what the audit does for a note it can read, other than the take-in rule.

## Known gaps

- **An owner outside GTD's catalog** (left as it is, by the owner's decision) with a GTD change and no waiting request is still held as *observation*, which never clears. No owner on the installation is outside the catalog.
- **An action rewritten with others loses its identity.** References kept elsewhere by identity, so far only Inbox Zero's follow-up, need attention.
- **A change GTD has not yet written comes back to the note** when the owner rewrites that line with others. The owner deletes it there if it is no longer wanted.
- **Starting a thread from an action wakes the projection.** After GTD commits *in progress*, the background projection calls Obsidian. With Obsidian away the thread starts and the start reports success; the projection's failure stays in its own job. The offline test's synthetic host had no personal Project, so the start stopped before it committed and the test never saw the call. [045](045-gtd-server-taken-apart.md#the-offline-test) closed the test gap.

## Size

Non-test GTD source (`.ts`/`.tsx`) was 13,964 lines before this slice and is 13,964 after: 46 lines added and 46 removed.

- **The rule** (−8): the *ambiguous rename* refusal and its type were deleted, net of the kept-action rule and the two review fixes, in `reconcile-actions.ts` and `action-store.ts`.
- **The reasons and their words** (+5): `hold-words.ts` +4, the registry +1.
- **The page fallback and GTD's own faults** (+3): `todo-section.ts` +5, the audit −2.

## Acceptance

- [`features/todo-edits.feature`](../../plugins/gtd/features/todo-edits.feature): 14 `@installation` scenarios on SQLite.
  - Two lines rewritten.
  - One line rewritten, which keeps its identity.
  - Lines added, removed, completed and reordered in one edit.
  - A thread's action in progress in GTD but not in the note: kept, written back once, then deleted for good.
  - A thread's action already in progress in the note.
  - A GTD rename waiting to be written: kept, never applied to the owner's line.
  - A note changed between GTD's two reads: held as *observation*, then cleared on the next pass.
  - A repeated line: held with the owner's words on the page and in the view, then cleared when the owner removes it.
  - A deletion an earlier GTD left waiting: needs attention, and is never bound to the new line.
  - A GTD rename ticked in the note: stays done.
  - A GTD rename moved in the note: takes the note's place.
  - A GTD addition the owner also added lower down: takes the note's place.
  - A numbered list where GTD cannot place a kept action: held as *section*, with the page listing GTD's actions.
  - A line repeating an action GTD has not yet written: held as *duplicate action*, cleared when the owner deletes the line.

  With the old reconcile put back, 11 of the 14 fail.
- [`test/action-application.test.ts`](../../plugins/gtd/test/action-application.test.ts) runs the rule against the memory and SQLite stores.
- [`test/hold-words.test.ts`](../../plugins/gtd/test/hold-words.test.ts) requires every recorded TODO reason to be classified:
  - one that clears by itself says GTD tries or checks again;
  - one that waits says what clears it and promises no retry;
  - `gtd_fault` says the fault is GTD's.
- [`test/todo-section.test.ts`](../../plugins/gtd/test/todo-section.test.ts): GTD's own rendering that does not read back is `gtd_fault`, and the page fallback lists every action, even one GTD cannot write.
- The in-step scenarios now expect `heading_missing` for a renamed heading.
- Every new or changed non-test line was mutated on a copy; each mutation was caught by a test.
- Trial on fresh copies of the installation's database and vault folders, with the real Obsidian plugin: the held Project ends with 12 actions equal to the note's 12 lines, in order, with the same statuses and contexts. Its note's checksum is unchanged, nothing is written, no vault file changes, and exactly one of 172 lists changes. The old build leaves it held. The copies have no sync status, so Obsidian's folder listing is refused there and every owner ends that trial with the self-clearing *inventory* hold.

## Review

An independent review on copies found the following; each is settled:

- **Fixed:** a GTD rename ticked in the note lost the tick; a GTD rename moved in the note kept GTD's place; a GTD addition the owner also added lower down kept GTD's place (found before this slice).
- **Fixed:** the words said GTD showed the actions "as it last read them", which is untrue once GTD has changed them; they now say GTD shows its own. The *section* words promised too little for very long tasks and hidden characters, and now name them.
- **Fixed:** a page with a held section could fail to load when GTD could not place its actions in the note's text; it now lists them as plain lines.
- **Removed:** a separate settle for the legacy waiting deletion, which the projector already settles as needing attention; a clock option and a step no scenario used.
- **Left, with reasons:** the `gtd_fault` sites for an inconsistent legacy baseline, a failed legacy restore and the refill mismatch have no scenario; they are faults in GTD that no owner edit produces, and their rendering cases are unit-tested. `first_task` has no scenario.

## Rendered review

Only words changed on the page and in the Obsidian view. The table above shows them. No layout or control changed.

## Go-live

On 10 December 2026, from `04659bb8`:

- **Before the reload:**
  - GTD's database was backed up online, with integrity ok, 172 active owners and no pending requests.
  - Each owner's action count, list hash and hold were recorded, and every file in the vault's Projects and Areas folders was checksummed (371 files).
  - No Inbox Zero review was in progress.
- **Trial on fresh copies of both, with this build:** the result was as under Acceptance.
- **Reload:** GTD was built and reloaded from the local-path checkout, with its ID, settings, enabled state and data kept.
- **After the reload, reads only:**
  - The held Project's hold cleared at the audit's first pass over it, eight minutes after the reload.
  - It has 12 actions equal to the note's 12 lines, in order, with the same statuses. Its note's checksum is unchanged, so GTD wrote nothing.
  - After one full audit rotation, that Project is the only one of 172 whose list changed. Every other owner's list, count and hold are as before.
  - No hold of any kind remains, and the in-step view says GTD and Obsidian agree.
  - All 371 vault files are unchanged.
  - No warning or error has been logged since the reload.
- **Way back:** revert the task commits, then rebuild and reload GTD. The old build reads the new state. The backup is kept with the operator's records.

