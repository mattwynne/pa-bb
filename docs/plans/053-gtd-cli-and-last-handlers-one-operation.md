# 053 — The CLI and the last handlers: one operation, every front door

**Status** · Delivered and running on local-path BB. Follows [052](052-gtd-people-one-operation.md).

Every `bb gtd` command now parses its options, calls one function and formats the answer. The CLI commands that held logic, the RPC method `inventoryRevision`, the mention providers' ranking, `resolveAreaReference` and the Area Standard read and save each call one operation. No command's name, options, help, output fields, field order or exit codes changed, and nothing an agent, the panel or Inbox Zero sees changed. The rule is set out in [ADR 0014](../adrs/0014-one-operation-every-front-door.md).

## Why

[052's table](052-gtd-people-one-operation.md#handlers-today) left two rows: `inventoryRevision`, which spans every subject, and five CLI commands. Read against the rule at this slice's start, the 17 CLI commands were:

- **Four that held logic.**
  - `catalog status` built its whole answer from six import states, four stores, the listings, the readiness flags and the job record.
  - `catalog check` chose between the import's dry run and the projection check, chose whether to pass the Areas, and split problems from information.
  - `ownership sync` wrapped the ownership adapter in write admission and a 90-second limit.
  - `prefix-active-projects` paged the active listing, chose unprefixed titles up to the limit, prefixed them one at a time and stopped at the first failure.
- **`ownership status`**, which checks its options, calls the adapter and sets exit 2 on a hold. That is parse, call and format, and it stays.
- **`area-targets`**, which calls the same browse as its tool. The tool adds one admission guard before the browse, so both stay.
- **Eleven that already called one function shared with their other doors** (see [Handlers before and after](#handlers-before-and-after)).

Four handlers outside the CLI also held logic: `inventoryRevision` (a sum of four stores' revisions and readiness flags), `resolveAreaReference` (a readiness check), the Project and Area mention providers (ranking), and the Area Standard read and save behind the RPC and two tools (readiness, lookup and the mapping of each save outcome). All four are in this slice.

## The answer tests, first

Before any code moved, three test files pinned every answer through the doors BB registers, on synthetic data. Each pin is the exact stdout, stderr and exit code, or the exact answer, plus the log lines. Only generated IDs, versions and clock figures are masked.

- **`test/cli-doors.test.ts`**: all 17 commands and `inventoryRevision`, in 13 scenarios and 229 pins, compared with a committed file of expected answers (`test/cli-doors.pins.json`). It covers:
  - no vault, before the import, and an import that waits;
  - after the import: catalog status and check, ownership status and sync by path, by page and with each refused option combination;
  - pages and findings, including a note that has gone and a title taken;
  - every listing with its paging, cursors and refusals;
  - the four action commands;
  - both prefix commands with a model, with failures and with no model;
  - `inventoryRevision` before the import and after each kind of change;
  - Obsidian offline;
  - shutdown, with a write held open.
- **`test/reference-doors.test.ts`**: the mention providers' search for each kind. It pins starts-with before contains, ten at most, ties in listing order, case and Unicode folding, no match and an empty query. It also pins resolving a good route and a bad one, search before the import, and `resolveProjectReference` and `resolveAreaReference` by ID, by an earlier path, for an unknown record, in another source, and before the Projects or Areas are imported.
- **`test/standard-doors.test.ts`**: the Standard read and save through the RPC and both tools, and the note text that reaches Obsidian. Reads cover a Standard, a child Area not yet read, a folder Area and an unknown Area. Saves cover saved, repeated, a reused operation ID, unchanged, changed underneath, an invalid section and no Standard, plus the schema refusals. It also pins before the import, while the Standard import waits, and after shutdown begins.

The tests were committed passing on the code before the move and were not edited afterwards. The existing suite passed throughout with no expectation changed: 256 tests before, 280 after, and both spec runs at 238 scenarios and 73 scenarios.

No test runs a title-prefix command or a Standard save against the owner's data.

## Handlers before and after

| Front door | Before | After |
| --- | --- | --- |
| `catalog status` | The whole answer assembled inline | `catalogOps.status()` |
| `catalog check` | Dry run or projection check, Areas choice, problem split inline | `catalogOps.check()` |
| `inventoryRevision` | The sum inline in `server/inventory.ts` | `catalogOps.revision()` |
| `ownership sync` | Write admission and 90 s limit inline | `ownershipSync`; the door keeps its option check and exit code |
| `prefix-active-projects` | Selection, limit, stop rule inline | `projects.prefixActive`, which reuses `prefix` |
| `resolveAreaReference` | Readiness check inline | `catalogOps.areaReference` |
| Project and Area mention search | Ranking inline in `server/inventory.ts` | `rankMentions` in `domain/mentions.ts` |
| `readAreaStandard`, `gtd_read_area_standard` | One closure in `server/areas.ts` | `standardOperations().read` |
| `saveAreaStandard`, `gtd_save_area_standard` | One closure in `server/areas.ts` | `standardOperations().save` |

`catalogOperations` and `ownershipSync` are in `application/catalog.ts`, with their ports declared beside them. `standardOperations` is at the end of `application/areas.ts`, beside the Standards themselves. `prefixActive` is in `application/project-operations.ts`, whose ports gained the listing read. The ports objects in `server/inventory.ts`, `server/areas.ts` and `server/projects.ts` only bind stores, functions GTD already has and the adapter's sync. Behaviour that differed by caller is a parameter: the caller's signal and the listing owner.

`prefixActive` answers a listing that failed or was partial as a value, so the command keeps today's split exactly. A listing refusal is a CLI refusal with its code and hint. A failure during a prefix is not caught, as before.

The commands left as they were each call one function that their other doors also call. Not all of these functions are in `application/`; this table says where each lives, so that "no door holds a rule of its own" does not claim more:

| Command | The function both doors call | Where it lives |
| --- | --- | --- |
| `projects`, `areas` | The listing reads behind `gtd_list_projects`, `gtd_list_areas` and RPC `listProjects`, `listAreas` | `server/projects.ts` (ADR 0014's read-closure exception) |
| `prefix-project-emoji` | `projects.prefix`, as `gtd_prefix_project_emoji` | `application/project-operations.ts` |
| `actions list`, `add`, `edit`, `delete` | `actions.list` and `actions.change`, as the four action tools | `application/action-operations.ts` |
| `contexts`, `actions browse` | The paging and filter functions behind `gtd_list_contexts` and `gtd_browse_actions` | `core/action-tools.ts` |
| `mutations needing-attention` | The request queue's `attention()` | `core/mutations.ts` |
| `sources` | `connectedVaults`, an adapter read; its `GTD sources <code>` line is its format step | `adapters/obsidian.ts` |
| `ownership status` | The ownership adapter's `status` | `adapters/project-action-ownership.ts` |
| `area-targets` | The browse behind `gtd_browse_area_targets` | `core/project-changes.ts` |

**How the handlers were checked.** Each of the 17 command handlers in `server/cli.ts` and `core/action-tools.ts`, `inventoryRevision`, both resolvers, both mention providers and the four Standard doors was read against the rule, and the review read them again. A typecheck reporting unused locals shows no helper left in `server/cli.ts`, `server/inventory.ts` or `server/areas.ts`. What remains at the doors is:

- option checks, such as the ownership commands' combinations and the reference schema for `prefix-project-emoji`;
- exit codes from the answer (2 on a hold, a partial page, or a prefix neither renamed nor skipped);
- plain or JSON output, and the refusals' words, codes and hints;
- the CLI's default 30-second limit where BB gives no signal, which the tools and RPC methods receive from BB instead;
- the mention providers' empty-query answer, time limits and result shape.

## Differences between doors, decided

All seven were decided at checkpoint 1 and are kept:

1. **`area-targets` and `gtd_browse_area_targets`.** The tool admits first: during shutdown, or with its call aborted, it answers `isError` "Evidence unavailable or changed. Inspect the Project and its notes before any further write." with the line `GTD project_change not_confirmed`. The command does no admission, ignores the caller's signal and answers during shutdown. Its refusals have the same words, the code `source_unavailable` and no log line.
2. **`projects` and `areas` against their tools and RPC methods.** A cursor belongs to the CLI's thread (or `cli`), the tool's thread, or `rpc`, so a cursor from one door does not continue in another. The command defaults to a 30-second limit when BB gives no signal, and exits 2 on a partial page.
3. **`prefix-project-emoji` and `gtd_prefix_project_emoji`.** The command defaults to a 30-second limit, exits 2 unless the title was renamed or skipped, and answers in plain text or JSON.
4. **`contexts` and `actions browse` against their tools.** Only the command parses `--contexts` as JSON and has `--no-context`. The failure words are the same; the command exits 2 when the page is incomplete.
5. **The four `actions` commands against the four action tools.** The tools report to the thread-suggestion observer and accept an operation ID; the commands never pass one, accept `open` and `complete` as aliases, and word their outcomes their own way.
6. **`catalog status`'s `checks` and `gtd_read_in_step`.** Both read the same job record with the same "imports finished" flag. No difference.
7. **`sources` and the Vault setting's choices.** The setting lists vaults once at start and adds remembered vaults; the command asks live and does not.

The Standard doors differ too, as before: for an Area with no Standard, the RPC throws "This Area has no Standard. Add an Area note in Obsidian to set one." and the tool answers `isError` with "No Area with a note has this ID. Use the exact source and Area ID from gtd_list_areas."

## Commands and options nothing can use

Each is kept:

- **`catalog check` before the import can only run on a new installation.** Its branch runs while GTD has no catalog scope. The scope is written once, at the first import, and nothing removes it, so on an installation that has imported, the branch is unreachable. On a new installation it is the only way to see what holds a first import.
- **`--source` on `ownership status` and `ownership sync` can no longer tell two owners apart.** An owner takes its source from the one import or from the catalog's scope, so no note path is owned in two sources. On the owner's installation there are 172 owners, all in one source, and no path in two. Naming another source only turns the answer into a hold with exit 2.
- **`prefix-active-projects`' refusal "Active inventory is incomplete." can no longer happen, and neither can `projects` exiting 2 on a partial page.** GTD lists Projects only from its own catalog once it has imported, and that listing always says it is complete; before the import the listing refuses instead. No test reaches either branch, for that reason. Found by the review.
- **The `move` field of an ownership status row is never printed.** Nothing in GTD sets an owner's move any more; none of the 172 owners has one.

## What stayed the same

Compared with the build before the slice, by capturing every registration in a fake host:

- The agent tools' names, parameter schemas, descriptions, presentation and order are identical: 47 tools.
- The RPC methods and contract, the CLI's commands and options, schedules, services, mention providers, settings and the agent configuration are identical.
- Every command's help, and the top-level help, error and unknown-command output, are byte for byte the same.
- The startup trace is identical, with handlers compared as a set.
- The offline classification table is identical: 101 entries, plus 17 CLI rows.

Every read-only command was run on fresh copies of the owner's database and vault folders, through the build before and the build after, each with its own copy of the same snapshot: 416 invocations covering every ownership page and owner, every Project and Area listing in every status and page, the actions of every Project and Area, contexts, both browse modes, every Area folder, `sources`, `mutations needing-attention`, `catalog status` and `catalog check`. Each output, with clock figures and cursors masked, is identical between the two builds. Neither build changed a vault file or attempted a write.

Inbox Zero's own tests and its iCloud sync rehearsal were run unedited against this build and the build before, with a short temporary folder for the rehearsal's sockets, removed afterwards. The iCloud plugin and the scratch wrapper were not changed. The counts are identical: typecheck clean, 6 scenarios and 47 steps, 158 node tests (152 passed and 6 skipped), and in the sync rehearsal 12 tests (9 passed and 3 skipped), with the same skip reasons.

## Size

Non-test GTD source is 14,957 lines, against 14,868 at the slice's base (+89), counted as `.ts` and `.tsx` under `plugins/gtd` outside `test/` and `features/`:

- **New behaviour: 0.**
- **Port declarations and wiring: +32.** `CatalogPorts`, `OwnershipSyncPorts`, `StandardPorts` and the listing port, their imports, and the lines in the server modules that build each operation from its ports.
- **Everything else: +57** (26 comment lines, 31 code lines). These are the signatures, return values and doc comments of the nine operations that were inline in handlers.

Across the five handler slices, [046](046-gtd-projects-and-thread-links-one-operation.md#size) (+71), [048](048-gtd-actions-and-plugin-requests-one-operation.md#size) (+148), [051](051-gtd-mail-one-operation.md#size) (+105), [052](052-gtd-people-one-operation.md#size) (+226) and this one (+89), non-test GTD source grew by 639 lines: 25 of new behaviour (046's agent Done), 361 of port declarations and wiring, and 253 of everything else.

`server/cli.ts` went from 197 to 142 lines, `server/areas.ts` from 62 to 42 and `server/inventory.ts` from 197 to 190.

## Handlers today

Handlers holding logic other than parse, call one operation, format. This updates [052's table](052-gtd-people-one-operation.md#handlers-today):

| Subject | RPC | Tools | Module |
| --- | --- | --- | --- |
| People | none of 10 | none of 8 | `people.ts`, `areas.ts` (roles) |
| Projects and Areas | none | none | `projects.ts`, `inventory.ts`, `areas.ts` (Standards) |
| Actions | none | none | `actions.ts`, `threads.ts` |
| Plugin requests | none | — | `actions.ts` |
| Mail | none of 8 | none of 7 | `correspondence.ts`, `areas.ts` (`readAreaMailStatus`) |
| Threads | none | none | `threads.ts` |
| CLI | none of 17 | | `cli.ts`, `core/action-tools.ts` |
| Mention providers | none of 2 | | `inventory.ts` |

No handler holds a rule of its own. Where the function a door calls is not in `application/`, the [table above](#handlers-before-and-after) says where it is.

## Known gaps

- **`catalog check`'s problems are pinned one at a time.** The command lists them in the order of the Projects' generated IDs, so a pin with two problems would not be stable. Each kind of problem is pinned alone.
- **No test lets a time limit run out.** `catalog check` has 180 seconds, `prefix-active-projects` 120 and `ownership sync` 90; each is composed as before, as the review confirmed by reading. Cancellation and shutdown are pinned for each; the limit running out is not.
- **The held owner is not pinned through `ownership status`.** The tests reach the "awaiting Obsidian" state of `catalog status` instead; the hold's exit code 2 is pinned through an unknown path and an unknown source.

## Known faults, pinned and left

Each is today's behaviour, pinned by a test, and moved unchanged:

- **`prefix-project-emoji` with an unknown `--source` still renames the Project by its ID.** For the owner, this means a command naming the wrong source still prefixes the Project with that ID, where every other command refuses.
  - **2026-12-11:** closed in [067](067-gtd-wrong-answers-and-dead-branches.md#wrong-answers-corrected).
- **An Area Standard save during shutdown is still taken.** Standard saves do not pass write admission. For the owner, this means a Standard saved in the seconds while GTD is reloading is kept and reaches the note afterwards, where other changes made then are refused.
  - **2026-12-11:** kept as it is, and proven in [066](066-gtd-stopping-answers-and-time-limits.md#changes-taken-while-stopping-proven).
- **`catalog check` lists problems in the Projects' generated-ID order.** For the owner, this means the order of the problems can differ between installations with the same notes; nothing is lost.
- **`area-targets` ignores the caller's signal and answers during shutdown.** For the owner, this means nothing visible: it reads GTD's own copy of the Areas folder.

## Review

An independent read-only review compared each moved piece with the code before the move, ran the suite, the typecheck and the three new test files, and read every door against the rule. It found no changed field, field order, word, exit code or log line; no status or check figure computed differently; no write that could run twice, after shutdown or report success before GTD committed; and no difference between doors beyond those listed. None of the known faults is worse.

- **An answer no test pins:** `prefix-active-projects`' partial-listing refusal. It cannot happen ([Commands and options nothing can use](#commands-and-options-nothing-can-use)), so it is recorded there and not pinned.
- **The time limits are not tested running out.** Recorded as a [known gap](#known-gaps).
- **A comment had moved off `revision()`** onto `areaReference`. Put back.
- **The mention provider answers a blank query itself** before `rankMentions` would. It does so to skip reading the inventory, and gives the same answer; a comment now says so.

## Rendered review

No page changed in this slice: no panel source changed. Two rendered runs were made in a disposable BB with synthetic data, at 1280 and 390 px, on the build before the slice and the build after:

- **The default run**, which includes the Area page with its Standard (view, edit, waiting and both holds), the Project page, the in-step page and every other default mode. Both builds passed, with the same 59 check lines. The first attempt on the build before stopped 39 seconds in, when the disposable BB's server refused connections after a page reload, before any GTD screen was checked. The rerun passed.
- **`mention`** (`test/mention-rendered-review.mjs`), GTD mentions in a thread from GTD's copy: Project, landing-note and folder-only mentions, the resolved context and the detail links. Both builds passed at both widths, with the same check lines. This is the run that shows the moved mention ranking.

Of 204 screenshots in the default run, 110 differ between the builds, against 114 between slice 15's two builds, where the panel did not change either. The ones that differ most show a dialog or bottom sheet caught at a different point of its fade or slide-in, and the operation IDs each run generates. One shot, the Project actions list at 1280 px, shows a thread page on the build after; the same variant appeared on slice 15's build after, so the shot catches the run's next step rather than this change.

`person-avatar` and `flow-history` show no screen this slice touches and were not run. `native-refresh` needs Obsidian Desktop and cannot run here. No rendered run reached a real outside service, as [052](052-gtd-people-one-operation.md#rendered-review) describes for these harnesses.

## Go-live

The slice went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. No import ran and no data changed.

**Before the reload:**
- No Inbox Zero review was in progress, no request was queued or in delivery, nothing was waiting on input, and GTD had written nothing for over an hour. Two reads 15 minutes apart agreed.
- A database backup and checksums of the Areas, Projects, People and Contexts folders were taken.
- The build before and the final build were tried on fresh copies of the live database and vault through one full audit rotation. Both kept the same owners, lists, counts, holds and conversations, changed no vault file, attempted no write and called no other plugin. They differed only in one timing figure.
- Every read-only command was run against the running build, 416 invocations, all answering. Every Project, Area and person page, 322 in all, was captured as counts and section states.
- The loaded build is byte for byte the build that was compared, tried and reviewed.

**After the reload, reads only:**
- All 416 read-only invocations gave the same output as before the reload, apart from clock figures, except one: `catalog status`'s coverage of the TODO audit and conversation passes read 12 before and 16 after. The audit covers its owners 16 a minute over a rotation, and the last pass of each rotation covers what remains, 12; the capture before the reload followed such a pass. Nothing the owner did changed an output.
- All 322 pages were identical, and so were the in-step read, the job checks and the audit rotation.
- Every minute and five-minute job ran after the reload with the same coverage, and none was overdue. The hourly history job was not overdue. The one-time imports job does not run once the imports are done, as before.
- A session started after the reload received the same 47 GTD tools, each with the same description, byte for byte. That session lists tools alphabetically, so the order rests on the loaded build being the compared build, whose tool order is unchanged.
- No Inbox Zero review, no GTD request and no change to a Standard or a Project was made between the reload and the last check.
- No vault file changed, and no warning appeared.
