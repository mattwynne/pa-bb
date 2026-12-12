# 052 — People: one operation, every front door

**Status** · Delivered and running on local-path BB. Follows [051](051-gtd-mail-one-operation.md).

Every user operation on a person, and on the roles people have on an Area or Project, now has one operation function in `application/people-operations.ts`. Its RPC method and its agent tool each parse, call that function and format the answer. `server/people.ts` builds the operations from a ports object and registers their doors; `server/areas.ts` registers the two role tools and the role read over the same operations. Calls to Obsidian, the bio research thread, Gravatar, the image search and public pages go through ports whose adapters are in `adapters/`. Nothing a person, an agent or Inbox Zero sees changed. The rule is set out in [ADR 0014](../adrs/0014-one-operation-every-front-door.md).

## Why

[051's table](051-gtd-mail-one-operation.md#handlers-today) left People as the last subject whose handlers held logic: "11 of 11" RPC methods and "2 of 8" tools. Both counts were carried over unchanged from [045](045-gtd-server-taken-apart.md#handlers-today), and only one was right:

- **"11" was never the number of People RPC methods.** At 045's commit, `server/people.ts` registered 9 People methods and `server/areas.ts` registered `readRelationships`, the roles on an Area or Project: 10 in all. No count of the code gives 11. All 10 held logic, either in the handler or in a closure of the registration module that only that handler called.
- **"8" is the right number of tools:** the 6 in `server/people.ts` and `gtd_list_relationships` and `gtd_update_relationships` in `server/areas.ts`. "2 of 8" counted only the tools with logic in their own body (`gtd_draft_person_bio`, which drafted, reviewed and saved, and `gtd_read_person`). By the measure the RPC count used, all 8 held logic: the other six called closures in the registration modules that held it.

The row now reads none of 10 and none of 8 (see [Handlers today](#handlers-today)).

## The answer tests, first

Before any code moved, `test/people-doors.test.ts` pinned every answer of the People and role doors through the doors BB registers, on synthetic people. Each covers success, every refusal, the exact words, the shape and the log lines. Obsidian is the scenarios' stand-in, wrapped by a recorder; the bio research, the photo fetches and the public page reads are fakes that record what GTD sends them. Only generated IDs, versions and elapsed times are masked. The tests pin:

- Before the import: every People RPC method and tool, including the commands that read the note and do not wait.
- `readPerson`, `readPersonPortrait` and `gtd_read_person`: by Person ID and by note path, with and without a profile, a note that has gone, every refusal, and no Obsidian call.
- `listPeople` and `gtd_list_people`: everyone, by Area with its Projects, pages of 50 by name then note path, an unknown Area.
- `resolvePeople`, for the panel and Inbox Zero alike.
- `listPersonRelationships` and `gtd_list_person_relationships`: Areas and Projects by kind and title, none, a note GTD has not seen, refusals and their lines.
- `draftPersonBio`: exactly what leaves GTD for the research (the name, the restricted affiliation and only the note's public links, without query strings), research unavailable, the caller gone, too little evidence, a draft, and a draft that cites a page it may not.
- `savePersonBio`: saved, the note changed underneath, expired, refused, uncertain in three ways, the vault setting cleared, the fields Obsidian receives, and the 15-second limit on the copy afterwards.
- `gtd_draft_person_bio`: the review form's title, renderer and payload; saved with a fresh UUIDv7 operation ID; and the draft forgotten on every path (submitted, cancelled, empty, malformed, save refused, form failed).
- `lookupPersonAvatar` and `gtd_lookup_person_avatar`: candidates from linked profiles, Gravatar and the image search, each provider's answer, and exactly what each service receives: the Gravatar address from the email's hash, the image search's query (name and affiliation, or an override) and headers, the pages read, and each fetch's 6.5-second limit and the 9.5-second limit on the profile reads.
- The first lookup right after the import: it answers the note's version now, and a save with that version is accepted.
- `savePersonAvatar` and `gtd_save_person_avatar`: PNG, JPEG, GIF and WebP, a candidate, an unavailable candidate, expired, an unknown type, the note changed, uncertain, refusals, and the settings changing while a candidate is fetched.
- `readRelationships`, `gtd_list_relationships` and `gtd_update_relationships`: reading by ID and path, every outcome of a change (applied, repeated, conflict, unchanged, invalid, outside the People folder, person missing), a note GTD has not seen found in the People folder, an incomplete listing, Obsidian offline, an unknown or folder Area, a cancelled call, and the note text after projection.
- Every People door after shutdown begins, and which outside calls are still made.
- The bio research GTD runs itself, through a stand-in BB: its hidden thread's title, metadata and prompt, and its three time limits (75 seconds, and 5 seconds each to stop and archive the thread).

The tests were committed passing on the code before the move and were not edited afterwards. The review asked for more pins, added at the end of the same file in a separate commit; they pass on the code before the move too (see [Review](#review)). A further three tests in `test/person-research.test.ts` cover the research rules the adapters hold. The existing suite passed throughout with no expectation changed: 232 tests before, 256 after, and both spec runs at 238 scenarios and 73 scenarios.

No test reaches a real outside service. Every installation in these tests is given fake photo fetches, public page reads and bio research, which record each call; the test that runs GTD's own research uses a stand-in BB whose thread answers from the test.

## Handlers before and after

| Front door | Before | After |
| --- | --- | --- |
| `readPerson`, `gtd_read_person` | Readiness, lookup by ID or path, profile copy, links inline | `people.read`; the tool splits the photo into an image part |
| `readPersonPortrait` | Lookup and photo inline | `people.portrait` |
| `listPeople`, `gtd_list_people` | Area filter with its Projects, sort and paging inline | `people.list` |
| `resolvePeople` | Link matching, note-gone check, page links inline | `people.resolve` |
| `listPersonRelationships`, `gtd_list_person_relationships` | Role owners, sort and refusal words inline | `people.involvement` |
| `lookupPersonAvatar`, `gtd_lookup_person_avatar` | Note read, affiliation, settings key and lookup inline | `people.findPhotos`; the tool formats thumbnails as image parts |
| `savePersonAvatar`, `gtd_save_person_avatar` | Write admission, candidate check, settings re-check, Obsidian save, receipt check and copy inline | `people.savePhoto` |
| `draftPersonBio` | Note read, what may leave, research, citation check and draft store inline | `people.draftBio` |
| `savePersonBio` | Write admission, draft checks, Obsidian save, receipt check and copy inline | `people.saveBio` |
| `gtd_draft_person_bio` | Draft, review form, save and draft removal in the tool | `people.reviewBio`, given the review form as a parameter |
| `readRelationships`, `gtd_list_relationships` | Owner lookup, folder-Area rule, hold and refusal inline in `server/areas.ts` | `people.roles` |
| `gtd_update_relationships` | Write admission, owner lookup, People folder catch-up, settings re-check and change inline in `server/areas.ts` | `people.changeRoles` |

The operations' ports are declared beside them in `PeoplePorts`. The ports object in `server/people.ts` only binds: each entry is a store, a function GTD already has, or a named adapter. It holds no condition that can change an answer or choose what leaves GTD. The choice between a test's fake and the real service (`dependencies?.researchBio ?? …`) was there before.

The rules that decide what leaves GTD or which answer is given are in the operations. Where a rule needs URL, address or schema parsing, which `application/` may not import, the operation calls it through a port and the adapter has a test of its own:

- **Only public links go to research** (`publicLinks`) and **a draft citing any other page is refused** (`citable`). Both need `node:net` and the contract's zod schemas, so they are in `adapters/person-services.ts`, tested in `test/person-research.test.ts`. The draft operation decides when each applies.
- **The research answer is checked against the contract** by `bioResearcher` in the same adapter, which throws on a mismatch; the operation answers unavailable.
- **The settings a photo candidate is offered under** are one key, `photoSettingsKey`, which hashes with `node:crypto`. The operation compares keys.
- **A note a command may read or write** must be directly in the configured vault's People folder: `personNoteTarget` in `adapters/person-notes.ts`, which needs `node:path` and the contract's folder schema. The operation applies the note-gone and other-person rules before it.
- **Who has a role in an Area** (`areaRoleOwners`), **which Project or Area a role is on** (`roleOwnerTitle`) and **which Project or Area a role request names** (`roleTarget`) are in `adapters/people-catalog.ts`. The rule that a folder Area has no roles is in the operation.
- **The People folder now** (`peopleFolderNotes` in `adapters/person-notes.ts`) lists the folder and gives the settings key it was listed under; the operation refuses a listing made under settings that have since changed and takes in only a complete one.
- The Obsidian reads and saves (`personNotes`) check each receipt against the contract and throw when they cannot.

`bioAffiliation`, a pure rule without imports, moved from `core/person-profile.ts` to `domain/people.ts`.

**How the handlers were checked.** Each of the 10 RPC handlers and 8 tool handlers in `server/people.ts` and `server/areas.ts` was read against the rule, and the review read them again. A typecheck that reports unused locals shows no helper closure left in either module besides the photo lookup's construction and the ports object. What remains at the doors is formatting:

- `gtd_read_person` splits the photo into its path and source and an image part;
- `gtd_lookup_person_avatar` gives each thumbnail as a URL or an image part;
- `gtd_draft_person_bio` gives `reviewBio` its review form: it opens BB's form with the title and payload, and reads the submitted text with the contract's schema, so an empty or malformed answer counts as nothing submitted;
- the tools' words when an operation throws, through `answerTool` or their own `catch`.

## Differences between doors, decided

All seven were decided at checkpoint 1 and are kept. Each is its door's format:

1. **Read.** The RPC answers the photo inline; the tool answers `avatar: { path, source }` and the photo as an image part. A refused read throws "Could not open this person." to the RPC; the tool answers `isError` with the same words.
2. **List People.** An unknown Area throws "GTD invalid source." to the RPC; the tool answers `isError` with "Could not load People."
3. **A person's relationships.** The RPC throws "Could not load related Areas and projects. Check the Obsidian vault and try again."; the tool answers `isError` with "Could not load related Areas and projects." The log line is the same.
4. **Photo lookup.** The RPC answers thumbnails inline as base64; the tool gives image parts and `thumbnail: url`. A refused lookup throws "Could not start a photo search for this People note." to the RPC; the tool answers `isError` with "Could not start a photo search."
5. **Photo save during shutdown.** The RPC throws "GTD cancelled."; the tool answers `isError` with "GTD is shutting down. Check the People note before trying again."
6. **Bio.** The panel makes two calls: `draftPersonBio`, then `savePersonBio` with its own operation ID, within the draft's 15 minutes. The tool drafts, opens the review form and saves with a fresh UUIDv7, and always forgets the draft. A cancelled or empty review answers `{ outcome: 'not_saved' }`. A form that fails, or a save that throws, answers `isError` with "The bio review did not complete. Open the People note before trying again." and the line `GTD person_bio_review unavailable`.
7. **Roles read.** The RPC throws "Could not load relationships. Try again shortly."; the tool answers `isError` with the same words.

## What stayed the same

Compared with the build before the slice, by capturing every registration in a fake host:

- The agent tools' names, parameter schemas, descriptions, presentation and order are identical: 47 tools.
- The RPC methods and contract (52 methods), the CLI, schedules, services, mention providers, settings and the agent configuration are identical.
- The startup trace is identical, with handlers compared as a set.
- The offline classification table is identical: 101 entries, plus 17 CLI rows.

No panel source changed. The panel bundle, built at both commits, is compared under [Rendered review](#rendered-review).

Inbox Zero's own tests and its iCloud sync rehearsal were run unedited against this build and the build before, with a short temporary folder for the rehearsal's sockets, removed afterwards. The iCloud plugin and the scratch wrapper were not changed. The counts are identical: typecheck clean, 6 scenarios and 47 steps, 158 node tests (152 passed and 6 skipped), and in the sync rehearsal 12 tests (9 passed and 3 skipped), with the same skip reasons.

## Size

Non-test GTD source is 14,868 lines, against 14,642 at the slice's base (+226), counted as `.ts` and `.tsx` under `plugins/gtd` outside `test/` and `features/`:

- **New behaviour: 0.**
- **Port declarations and wiring: +107.** `PeoplePorts` and the types it carries take 61 lines, since `application/` may not import the contract's zod types and declares the answers it needs. The adapters' imports, signatures and closing lines take 39, and the ports object and imports in `server/people.ts` 8, less one import in `server/areas.ts`.
- **Everything else: +119** (72 comment lines, 47 code lines). These are the named signatures and doc comments of 17 operations and helpers that were inline in handlers or closures, and the adapter bodies that were one-line expressions in the registration modules.

Across the four handler slices, [046](046-gtd-projects-and-thread-links-one-operation.md#size) (+71), [048](048-gtd-actions-and-plugin-requests-one-operation.md#size) (+148), [051](051-gtd-mail-one-operation.md#size) (+105) and this one (+226), non-test GTD source grew by 550 lines: 25 of new behaviour (046's agent Done), 329 of port declarations and wiring, and 196 of everything else.

`server/people.ts` went from 311 to 97 lines and `server/areas.ts` from 105 to 62. The logic that left them is in `application/people-operations.ts` (371 lines), where the layering test covers it.

## Handlers today

Handlers holding logic other than parse, call one operation, format. This updates [051's table](051-gtd-mail-one-operation.md#handlers-today):

| Subject | RPC | Tools | Module |
| --- | --- | --- | --- |
| People | none of 10 | none of 8 | `people.ts`, `areas.ts` (roles) |
| Projects and Areas | `inventoryRevision`, which spans every subject | none | `projects.ts`, `inventory.ts` |
| Actions | none | none | `actions.ts`, `threads.ts` |
| Plugin requests | none | — | `actions.ts` |
| Mail | none of 8 | none of 7 | `correspondence.ts`, `areas.ts` (`readAreaMailStatus`) |
| Threads | none | none | `threads.ts` |
| CLI | 5 commands | | `cli.ts` |

People is finished as a subject. Before this slice the row read "11 of 11" and "2 of 8"; the corrected count was 10 of 10 and 8 of 8 ([Why](#why)). What remains is `inventoryRevision` and the five CLI commands.

## Known gaps

- **A role on a Project or Area GTD no longer has is left out of a person's relationships, unpinned.** GTD keeps Projects and Areas after their notes are deleted, so no door reaches this in the tests.
- **That the bio tool forgets its draft when shutdown begins during the review is not shown.** The host closes the open form, and the tool answers `not_saved` with nothing sent to Obsidian (pinned). The panel's save, which would show the draft is gone, is itself refused during shutdown.
- **`savePersonBio`'s "vault changed" refusal cannot happen.** Changing the vault makes the note check refuse first (`unavailable`), or the draft's person no longer matches (`expired`). The branch is kept.
  - **2026-12-12:** removed in [067](067-gtd-wrong-answers-and-dead-branches.md#dead-branches-removed).
- **The bio tool's empty-review rule is split between the door and the operation.** The door reads the submitted text with the contract's schema and passes nothing for an empty or malformed answer; the operation answers `not_saved`. Both paths are pinned.
- **`person-avatar` still answers several GTD methods in the browser** (the photo search, the first bio draft, and the lists behind the People directory, the Relationships tables and the Area page), as [047](047-gtd-rendered-modes-and-area-thread-tool.md) records. Its checks on those lists test the page, not GTD. Saving a photo chosen from search results is not tested in it; the answer tests cover it.

## Known faults, pinned and left

Each is today's behaviour, pinned by a test, and moved unchanged:

- **An agent's photo search still asks outside services after shutdown begins.** Lookups do not pass write admission. The panel's lookup is refused because BB ends its call when GTD stops, but `gtd_lookup_person_avatar` runs under the agent's call, which goes on: it reads the person's note and asks Gravatar, the image search and the person's linked pages. For the owner, this means a photo search an agent starts in the seconds while GTD is reloading or BB is stopping can still send the person's email hash, name and affiliation to those services, though its answer may never be shown.
  - **2026-12-11:** closed in [066](066-gtd-stopping-answers-and-time-limits.md#faults-closed).
- **The Obsidian note read and the bio and photo saves have no time limit of their own.** They stop only when the caller gives up; the copy GTD takes after a save has 15 seconds. For the owner, this means that if Obsidian stops answering, drafting a bio, searching for a photo or saving either can wait until they leave the page or the agent's call ends, at any time, rather than saying it is unavailable.
  - **2026-12-11:** closed in [066](066-gtd-stopping-answers-and-time-limits.md#time-limits).
- **A lookup or a bio draft updates GTD's copy of the person's profile outside write admission, including during shutdown.** For the owner, this means a draft or photo search made while GTD is reloading can still refresh the name, organisation, bio or photo GTD shows for that person, where every other change made then is refused.
  - **2026-12-11:** closed in [066](066-gtd-stopping-answers-and-time-limits.md#faults-closed).
- **`readPersonPortrait` for a person GTD does not have throws "GTD invalid source." once People are imported, but answers no photo before the import.** For the owner, this means nothing visible: the page asks for a portrait only for a person it has listed.
  - **2026-12-12:** closed in [067](067-gtd-wrong-answers-and-dead-branches.md#wrong-answers-corrected): no photo in every case.

## Review

An independent read-only review compared each operation with the code before the move, line by line, and ran the typecheck and the suites. It found no change to an answer, refusal, log line or order of effects; no bio or photo that could be saved twice, lost, saved over a newer one or reported saved before GTD committed it; no outside call made twice, after shutdown where it was not before, without its time limit or with more of a person's details; no person's details in a log line; and no difference between doors beyond the seven listed. It confirmed the answer tests were byte-identical from their first commit.

- **Pins added**, each passing on the code before the move:
  - the bio tool when shutdown begins while the owner reviews the draft: the form is closed, `not_saved`, nothing sent to Obsidian;
  - a role change whose People listing was made under settings that have since changed: `unavailable` with its line, and the listing not taken in. Removing the settings check makes it fail;
  - the 64-draft limit: the oldest draft's save is `expired`, the next is saved;
  - both role doors' `notUpdated` when the Relationships table was edited in Obsidian.
- **Changed:** `reviewBio` answered a private outcome that its tool turned into the refusal. It now throws after its line, and the tool answers with the same words, so no other door can pass that outcome on.
- **Recorded as a known gap:** the role on an owner GTD no longer has, and the split empty-review rule.

## Rendered review

Every rendered mode that shows the People directory, a person page, a bio, a photo or a mention was run in a disposable BB with synthetic data, at 1280 and 390 px, on the build before the slice and the build after:

- **The default run**, which includes `people-directory` (the directory, the Area filter, a person page, a note that has gone, the waiting state), `people-relationships` and `relationships` (the Relationships tables on Project and Area pages), `area-relationship-review` and `action-contexts` (people in action text). Both builds passed all 54 checks, with the same check lines.
- **`person-avatar`**, the person page with GTD answering the page, the portrait, both saves and the second bio draft. Both builds passed at both widths, with the same check lines.
- **`mention`** (`test/mention-rendered-review.mjs`), GTD mentions in a thread from GTD's copy. Both builds passed at both widths.

The panel's source did not change, and its bundle and stylesheet are byte for byte the same at both commits.

The screenshots that differ between builds were compared pixel by pixel, and every People screen among them was inspected. They differ in text antialiasing, the slide-in of BB's bottom sheet, and the IDs each disposable run generates. One shot, the People directory filtered by Area at 1280 px, shows the person's initials on one build and their photo on the other; the same two variants of that shot appeared on the two builds of slice 14, where no People code changed. In this mode the browser itself answers the portrait, so the shot catches the list's redraw before the image loads.

`person-avatar` and the default run answer several GTD methods in the browser, as [047](047-gtd-rendered-modes-and-area-thread-tool.md) records. This leaves unchecked on the page: the People lists, the Relationships tables and the Area page as GTD answers them, the photo search, the first bio draft, and saving a photo chosen from search results. The answer tests cover each of these through the doors. `flow-history` shows no People screen and was not run. `native-refresh` needs Obsidian Desktop and cannot run here.

No rendered run reached a real outside service. In the default run nothing asks for a photo search or a bio draft; the only clicks on those buttons are in `person-avatar`. There, the browser answers the photo search and the first draft. The second draft reaches GTD's real research, which starts a thread on the disposable BB's default provider: the harness sets that to a local synthetic agent (`test/mention-review-agent.mjs`) that answers a fixed draft. The synthetic note has no web links, so no public page is read. The disposable BB has its own home and data folders, with no account and no provider credentials. Its result records `providerRuns: "synthetic only"`. The scratch wrapper cannot block the network (it refuses the namespace that would), so the absence of real outside calls rests on what the harness configures and, in the tests, on the fakes' records of every call, not on a network block.

## Go-live

The slice went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data.

**Before the reload:**
- No Inbox Zero review was in progress, no request was queued or in delivery, no bio research thread or review form was open, and GTD had written nothing for over an hour. Two reads 14 minutes apart agreed.
- A database backup and checksums of the Areas, Projects, People and Contexts folders were taken.
- The build before and the final build were tried on fresh copies of the live database and vault through one full audit rotation, the final build twice. All three runs kept the same owners, lists, counts, holds and conversations, changed no vault file, attempted no write and called no other plugin. They differed only in one timing figure and one extra startup pass of the people check, which earlier slices also saw vary with timing.
- Every Project, Area and person page, 322 in all, was captured as counts and section states. The People jobs covered 150 people.
- The loaded build is byte for byte the build that was compared, tried and reviewed.

**After the reload, reads only:**
- All 322 pages were identical, and so were the in-step read, the job checks and the audit rotation.
- Every minute and five-minute job ran after the reload with the same coverage, and none was overdue. The People jobs still cover 150 people. The one-time imports job does not run once the imports are done, as before.
- A session started after the reload received the same 47 GTD tools, each with the same description, byte for byte. That session lists tools alphabetically, so the order rests on the loaded build being the compared build, whose tool order is unchanged.
- No vault file changed, and no warning appeared.
- Neither the owner nor an agent drafted or saved a bio, looked up or saved a photo, or changed a role between the reload and the last check.
