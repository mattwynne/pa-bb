# 072 — GTD: a bio that was not saved keeps the text he edited

**Status** · Delivered 2026-12-12; live after one reload.

On a person's page the owner can have GTD draft a bio from public sources. He reads the draft in a form, edits it, and saves it into the People note. Before this slice, when the save did not happen, his edited text was gone:

- GTD forgot the draft before it sent the save, so a second save of the same draft answered `expired`.
- The page closed the form after any answer.
- The words then told him to try again, with nothing left to try with.

[071](071-gtd-true-words-when-obsidian-cannot-read-a-note.md) recorded this as left for this slice.

## The rule

A bio save that was not saved keeps his text. What he can do with it depends on the answer:

- **Nothing was written, and the note is as it was when the bio was drafted:** `busy`, `unavailable`, `invalid_section`, and a `not_saved` with no reason. He can save the same draft again.
  - The form stays open with his text exactly as he left it, and Save bio is offered.
  - The draft gets a fresh 15 minutes from that answer.
- **This draft can never be saved** (`changed`, `expired`), **or GTD does not know whether the note was written** (`uncertain`, or a save that threw or ran out of time after it was sent). The draft is forgotten.
  - The form stays open with his text read-only, for him to select and copy. Save bio is not offered, and the other button reads Close.
- **Saved:** as before. The form closes and the page says so.

**A bio is never written twice.** Every save carries the version of the note the bio was drafted from. If an earlier attempt reached the note, the note's version has moved and Obsidian refuses the later save as `changed`.

- Obsidian's contract does **not** say in words that `not_saved` means nothing was written. That is implied only by `not_saved` being distinct from `uncertain` (`plugins/obsidian/contract.ts`, `outcome` and `savePersonBio`).
- By reading, the Obsidian plugin holds it. `writeCheckedNote` answers `not_saved` only in three ways:
  - before it starts writing: the vault is read-only, or the note's version differs;
  - for errors raised before the commit: the write check's `busy`, the re-check's conflict, the prepare step's `invalid_section` and `properties_unsupported`, an invalid path, a cancellation;
  - for a commit receipt marked `not_saved`, which only the Desktop path gives. Bio saves do not use the Desktop path.

  Every other failure after it starts answers `uncertain`.
- GTD's safety does not rest on that reading. It rests on the version guard, which the agreement check holds the real plugin to in two cases:
  - `person-save-bio-stale`: a save at a version that is not the note's is refused, and nothing is written;
  - `person-save-bio-twice`, new: a second save at the version the first was made against is refused, and the note holds the bio once.
- The missing sentence is a candidate for the Obsidian plugin's contract (see [Found and left](#found-and-left)).

**One save of a draft at a time.** A save takes its draft out of GTD's store before it is sent, as before. A second save of the same draft while the first is out answers `expired`, and the form does not send a second save while one is out. A retryable answer puts the draft back as the newest. If 64 drafts are already held, the oldest goes. A draft that had already expired is never brought back by a later save that could not be sent. Such a save answers `expired`, not `unavailable`, so it never says to save again when that cannot work.

**The agent's tool**, `gtd_draft_person_bio`, follows the same rule through its review form:

- While a save answers one of the retryable reasons, the form opens again with the text he submitted and the reason in the page's words, and saves what he submits next.
  - Each repeat needs him to press Save bio, and BB closes an unanswered form after 10 minutes.
  - Cancelling, or letting the form time out, answers `{ outcome: not_saved }`, as any cancel does.
- After `changed`, `expired` or an unconfirmed save, the form opens once more with his text read-only, the words (with the receipt ID when unconfirmed) and only Close. The tool answers what the save answered once he closes it, or the form times out or fails.
- The answer never carries his text.
- The tool's description gains one sentence (215 bytes):

  > If the bio is not saved, the form shows the user their reviewed text again, to save again where that can work or otherwise to copy; the tool answers once they have finished, so do not start another draft meanwhile.

  Nothing else in the tool list, the RPC contract, the CLI or the classification table changed.

## The cases

| How a save ends | Sent? | Could the note have changed? | Stored draft | The page | The tool |
|---|---|---|---|---|---|
| Saved | yes | yes | forgotten | form closes; "Bio saved in Obsidian." | answers saved |
| `busy` (Obsidian) | yes | no | kept, 15 more minutes | text kept, Save bio offered; "Obsidian is busy, so the bio was not saved. Save it again in a moment." | form again with his text |
| `invalid_section` (Obsidian) | yes | no | kept, 15 more minutes | text kept, Save bio; "Could not fit the bio into the People note. Take any heading or code block out of the bio, then save again. If the note's own formatting is wrong, correct it in Obsidian and draft a new bio." | form again |
| `not_saved`, no reason (Obsidian) | yes | no | kept, 15 more minutes | text kept, Save bio; "Could not save the bio. Check the People note in Obsidian, then save again." | form again |
| `unavailable` (GTD, not sent, draft still valid) | no | no | kept, 15 more minutes | as above | form again |
| `changed` (Obsidian, or GTD when the caller left before sending) | Obsidian's: yes; GTD's: no | no | forgotten | text read-only, Close; "The People note changed. Draft a new bio to review the current note. Your text is still here to copy." | read-only form, then the answer |
| `expired` (GTD; also a save GTD could not send once the draft is gone) | no | no | not there | text read-only, Close; "This draft expired. Draft a new bio. Your text is still here to copy." | read-only form, then the answer |
| `uncertain`, a throw after sending, 45 s passed | yes | maybe | forgotten | text read-only, Close; "Save unconfirmed. Check Obsidian receipt {id}. Your text is still here to copy." Draft bio stays held until reload | read-only form with the receipt, then the answer |
| The page's own call fails | maybe | maybe | as GTD answered | as unconfirmed | — |
| GTD shutting down before the save | no | no | untouched; dies with GTD | as unconfirmed | as before: the review does not complete |
| Page closed or another person opened mid-save | as answered | as answered | as answered | his text goes with the page | — |

**Focus and announcement.**

- After a retryable answer, focus returns to Save bio.
- After any other answer that is not saved, focus moves to the read-only text box.
- Close returns focus to Draft bio. After an unconfirmed save Draft bio is held, so focus goes to the receipt line instead.
- The words are in a status region that is in the form from the moment it opens, so a screen reader announces each answer on the page.
- The tool opens a new form for each answer, with the words already in it, so a screen reader would not announce them as a change. The text box and Save bio are therefore described by the words, and the control that takes focus (Save bio where offered, otherwise the text box) reads them.

**After an unconfirmed save, closing the form** leaves "Save unconfirmed. Check Obsidian receipt {id}." beside Draft bio, which stays held as before.

**After a reload:**

- the form and his text are gone, because they lived only in the page;
- Draft bio is offered again;
- the page shows GTD's copy. If the save landed, the bio shows after the next People check, within about 5 minutes;
- the earlier draft was forgotten, so nothing can send it again.

## Where his text lives

- **On the page:** in the open form's memory only, and, after an answer not saved, in the open draft's memory, so that the form shows his submitted text again if the page has to reload around it. It goes when he closes the form, the bio is saved, he leaves the page or opens another person (the person view is remade for each note), or he reloads.
- **In flight:** in the save request, GTD's save and the call to Obsidian. Nothing writes it to browser storage, GTD's database, a file or a log.
- **Through the tool:** the value he submits comes back through BB's form. BB never stores a form's payload or the submitted value, and GTD gives it no description to keep. The value is held in the review's own variable while the call runs, and shown in the next form's payload. It is never in a tool answer.
- **GTD's draft store** holds only the person, the note version and the expiry, never his text, as before.

**The cost and its bound.** A draft can now outlive 15 minutes from drafting, but only through his own repeated saves, each of which needs a retryable answer. Each such answer gives it 15 minutes from then. The store's bound of 64 drafts is unchanged.

## What the owner could meet

- A save Obsidian could not make leaves his edited text in the form. Where saving again can work he saves again; otherwise he copies it.
- **When a retry meets `changed`.** "Could not save the bio. Check the People note in Obsidian, then save again." covers causes that clear by themselves or with a settings change: Obsidian read-only during iCloud recovery, Obsidian or its vault not answering, GTD's vault setting changed. One cause clears only by changing the note: GTD answers `unavailable` without sending when the person's note is gone from GTD's view or another note is at its path. If he restores the note exactly as it was, saving again works. If he changes it, saving again answers that the note changed, with his text still there to copy. The same holds after `invalid_section` when the cause is the note's own formatting, which the words say.
- Through an agent, the call now stays open while the form is shown again, and answers once he has saved, cancelled or closed it.

## Found and left

- **The Obsidian contract does not state what `not_saved` means.** A sentence in `plugins/obsidian/contract.ts` saying that `not_saved` means nothing was written would make the guarantee GTD relies on explicit. This is a candidate for the Obsidian plugin; this slice does not edit it.
- **GTD shutting down before a bio save.** Nothing is sent, because GTD's write admission refuses and the call throws "GTD cancelled.". The page cannot tell that throw from a lost answer, so it shows the unconfirmed state, now with his text readable. If GTD answered `not_saved`/`unavailable` instead of throwing, the page could offer to save again after the restart. But the draft store is in memory and is empty after a restart, so the second save would answer `expired`. This is a candidate, not this slice.
- **After an unconfirmed save the person page takes no new draft until it is reloaded**, as before (left as instructed).
- **A retry form left open for more than 15 minutes.** The draft has then expired, so Save bio answers `expired`, and the form turns read-only with his text, after the busy words had said to save again in a moment. Each answer gives 15 minutes; a longer wait is not bounded further. Accepted.
- **A thread stopped just as he saves through the page.** GTD answers `changed` without sending, as before, so the form says the People note changed, which is not true. His text stays to copy. Before this slice the same words showed without it. A candidate.
- **Cancelling a retry form from the tool** answers `{ outcome: not_saved }`, without the earlier reason or operation ID, as any cancel does.
- **GTD shutting down while the tool's form is open.** The form follows the thread's signal, as the first form did. Submitting after shutdown answers that the review did not complete, and his text goes with the form. A read-only form still closes without writing.
- **The photo save** already kept his choice unless the note changed (`person-page.tsx`, `save`); it is unchanged.

## Proof

**Fail first.** The new and changed tests, run against the slice's base:

- 4 node tests fail; the agreement case agrees there too, since it tests Obsidian;
- all 8 bio scenarios fail. Three of them fail on the words only: what GTD does for a changed note, an unconfirmed save and a save that reached the note was the same on base;
- 10 of 11 new UI tests fail. The saved bio passes, as before.

The review's fixes were tested the same way. Against the code before them, 8 UI tests and 2 node tests fail.

**The suite on the final code:**

- 538 node tests;
- 495 + 72 scenarios (6,905 + 922 steps);
- 51 UI tests;
- `tsc` and `bb plugin types --check` pass.

The first three code commits (`c9d8b077`, `8a666acd`, `42e8b6ea`) also passed on their own.

**Compared with the build before the slice,** by capturing every registration in a fake host:

- `gtd_draft_person_bio`'s description gains the one sentence above (226 → 441 bytes);
- the capture's list of exported schemas gains `person-contract.ts:bioReviewForm`, the review form's shape. It is not part of the RPC contract.

Every other tool, the RPC methods and contract, the CLI, its help texts and the classification table are byte-identical.

**On copies of the owner's data.** Both builds ran on fresh copies of GTD's database (SQLite backup API; integrity ok) and of the vault's Areas, Projects, People and Contexts folders (547 files). The copies were settled once on base. Each build then ran start-up and one full rotation (22 minutes):

- no vault file changed and nothing was written;
- nothing was taken in or held, and the lists are identical;
- every table is identical apart from thread links' refresh times;
- the same three information lines once each, and no warnings.

Inbox Zero's tests pass unchanged (6 scenarios, 72 tests) at both builds.

**Rendered in BB** (`person-avatar`, 1280 and 390). The review answers the save call itself, so busy, changed and unconfirmed are shown without GTD. That GTD keeps or forgets the draft is proven by the node tests and the scenarios. Checks and accessibility text are compared, not pixels.

- **Base** (`a984401a`, passed): after every answer the form closes and his text is gone. Busy says "Draft it again in a moment". After unconfirmed, focus falls into BB's own chrome.
- **Final, first run** (`b4f60ad3`, stopped on the script's own check): the page showed the changed state correctly. The script expected the status line as `status: …`, but the accessibility snapshot's line begins `- status: …`.
- **Final, second run** (`7e9a3722`, the rerun the review's fixes required; stopped on the script's own check): the script checked focus as soon as Draft bio was back. Close moves focus on the next frame, so the check now waits for it, up to 5 seconds.
- **Final, third run** (`5bd777cd`, both widths, passed):
  - changed: his text read-only, Close, focus on the text, then on Draft bio after Close;
  - busy: his text kept, Save bio offered and focused, and saving again saves exactly his text;
  - saved: as before;
  - unconfirmed: his text read-only, Close, then the receipt with Draft bio held and focus on the receipt.

**Test setup.** The scratch jobs' `PATH` finds an older `bb` CLI than the one BB runs: 0.49.0 against the host's 0.50.1. Inside a job, `bb plugin types --check` therefore reports a false SDK pin mismatch: "pin is 0.6.157, host is 0.6.132". `sudo /usr/local/sbin/pa-scratch run -- bash -c 'which bb; bb --version'` shows it. Run with the host's `bb`, the check passes. This is a provisioning matter, not GTD's.

**Review.** One independent read-only review. It found nothing that writes twice, writes after a not-saved answer, or carries his text to a store, a log or an agent answer, and no tool call that cannot end. It raised four problems, all fixed, and the same reviewer re-read the fixes and found nothing:

- the tool's forms did not announce the answer they opened with;
- focus was lost after closing an unconfirmed save;
- his text was lost if the page failed to reload around the form;
- a save GTD could not send for a draft already gone said to save again.

Its notes are under [Found and left](#found-and-left).

## Live

Went live in one reload through BB's local-path reload, at 11:51:39–11:51:41 UTC, keeping GTD's ID, settings, enabled state and data. The proof above ran on `5bd777cd`. The live code is the same: after it come only this plan's commits.

**Before the reload:**

- a backup of GTD's database (SQLite backup API; integrity ok);
- checksums of the vault's Areas, Projects, People and Contexts folders (547 files);
- the catalog's status and check: 156 Projects, no problems;
- the out-of-step view: it agrees, nothing held, nothing waiting to be written, so no owner had unwritten Action changes;
- no Inbox Zero plan running or approved since the morning;
- 15 quiet minutes: no journal, request or row count changed.

**After the reload,** over one full rotation (22 minutes), reads only:

- no Action, Project, Area, person, journal, request or mutation row changed;
- no vault file changed, and none is newer than the reload;
- the out-of-step view agrees, with nothing held and nothing waiting;
- every job ran after the reload, and none is overdue. The catalog import runs only when one is requested and had not run before either;
- GTD logged its three information lines once each, and no warnings;
- each every-minute job ran in every minute for 15 minutes before and 20 after, with none skipped. Each starts at its usual offset in the minute, as before. In the first minute after the reload only, the conversation, thread-link and reactivation jobs started about 4 seconds later than their usual offset (at :12.4 rather than :07.5–:08.5); every later minute is on time;
- a fresh agent session sees the same 48 GTD tools, and `gtd_draft_person_bio`'s description ends with the new sentence;
- the running server bundle is the newest `server.cjs` under BB's plugin runtime folder, built at 11:51:40 UTC, and holds `bioRetryable` and `keepDraft`, which only the new source has. The page bundle, `dist/app.js`, rebuilt at 11:51:39 UTC, holds "Your text is still here to copy".

## Size

Non-test GTD source is 18,431 lines, against 18,352 at the slice's base (+79: 141 added, 62 removed), counted as `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd` outside `test/`, `features/`, `docs/` and `skills/`:

- the save's rule and keeping the draft (`application/people-operations.ts`, `domain/people.ts`): +48;
- the bio form, its words and its focus (`person-bio-form.tsx`): +31;
- the page's answer and its focus (`person-page.tsx`): −2;
- the review form's shape (`person-contract.ts`) and the tool's sentence (`server/people.ts`): +2.

The review's fixes added 8 of these.
