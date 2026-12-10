# 045 — GTD's server taken apart, nothing it does changed

**Status** · Delivered and running on local-path BB. Follows [042](042-gtd-offline-guarantee-and-in-step-view.md), [043](043-gtd-archive-never-refused.md) and [044](044-gtd-todo-edit-taken-in.md).

This slice split `plugins/gtd/server.ts` into modules by subject, built one composition root and one schedule table, and moved every handler unchanged. It did not make handlers thin. Today 26 of 55 RPC handlers, 23 of 46 agent tools and the CLI commands not listed below are parse, call one operation, format; the rest still hold logic of their own, now in their subject's module. The table and the list under [Handlers today](#handlers-today) are where the next slice starts.

## Why

`server.ts` was 2,273 lines, and `plugin(bb)` was one function of 2,185. Every RPC method, agent tool, CLI command, schedule and adapter of GTD was built and registered inside it, so no one could read the plugin's wiring in one sitting or see which module a change belonged to.

## The map before

`plugin(bb)` built, in this order: the job record; settings and vault discovery; write admission; GTD's stores (Projects, Areas, People, then the ownership adapter, then conversations and listing copies); the commands over them; the in-step view; the guarded SDK, by reassigning `bb`; source selection; the projection and refreshes; the six one-time imports; flow and its schedule. Then, interleaved: the people, projects, standards, relationships, actions, plugin requests, correspondence, threads, reactivation, inventory, mentions and Area mail front doors; one `rpc.register` with all 55 methods; the agent configuration; the import service and minute schedule; and the CLI.

## The modules after

- **`server.ts`** (49 lines) is the composition root. `plugin()` (21 lines) builds the modules in the order their schedules, events and shutdown steps registered before, registers the 55 RPC handlers in one call, registers the 46 agent tools from one ordered list, offers the same list to agents, starts the minute schedule and registers the CLI.
- **`server/compose.ts`** builds what the top of `plugin()` built, in the same order, and two names for the SDK: the plugin's own SDK for the projection, and the guarded SDK for everything else. `bb` is no longer reassigned. It also builds a collecting view: modules register agent tools through it, and the root registers them in one order. Two cycles are late-bound and commented: flow and the one-time import read the actions module, and an action tool reports to thread suggestions. Each is called only once GTD runs, as before.
- **`server/writes.ts`**: write admission and shutdown (`withWrite`, the ownership transition, closing, the lifetime signal, drain).
- **`adapters/settings.ts`**: settings, vault discovery and source selection.
- **`server/imports.ts`**: readiness and the six one-time imports with their waiting states.
- **`server/sync.ts`**: the projection and the listing, people, Standard and conversation refreshes.
- **`server/schedule.ts`** and **`application/checks.ts`**: one table of the 11 jobs (`jobTable`), with how often each is due and which of the same four BB schedules starts it (`production-action-delivery`, `project-reactivation`, `flow-history`, `deliver-mutations`). Every job runs only through the record; flow and plugin requests schedule through a view derived from the table, so no job is scheduled without its record.
- **Registration modules**, each one function over the composed dependencies, returning its RPC handlers and what other modules use: `people.ts`, `projects.ts` (with reactivation), `actions.ts` (with plugin requests), `correspondence.ts`, `threads.ts` (with action workflows), `inventory.ts` (with mentions and the in-step tool), `areas.ts` (Standards, relationships, Area mail) and `cli.ts`.
- **`server/answers.ts`**: `answerTool`, which registers a tool that answers its operation's result as JSON with the refusal it had before. 11 tools use it.

Nothing moved into `application/`: what the handlers do reads the adapters, which [ADR 0003](../adrs/0003-hexagonal-gtd-core.md) keeps out of it.

## Handlers today

Handlers holding logic other than parse, call one operation, format:

| Subject | RPC | Tools | Module |
| --- | --- | --- | --- |
| People | 11 of 11 | 2 of 8 | `people.ts` |
| Projects | 5 of 7 | 5 of 9 | `projects.ts`, `inventory.ts` |
| Actions | 7 of 10 | 3 of 4 workflow tools | `actions.ts`, `threads.ts` |
| Plugin requests | 4 of 5 | — | `actions.ts` |
| Mail | 6 of 9 | — | `correspondence.ts` |
| Threads | 3 of 8 | — | `threads.ts` |
| CLI | 5 commands | | `cli.ts` |

The four with the most logic:

- **`submitMutation` and the request queue's delivery callback** (`actions.ts`): RPC only (`requestProjectCreation`, `addAction`, `changeAction`).
- **The `changeProject` RPC** (`projects.ts`, inline, 24 lines): it branches to `changeCatalogProject` or `setCatalogStatus`, words the panel's answers and, when done, archives linked threads. The `gtd_change_project` tool calls `changeCatalogProject` and does not archive threads.
- **`createProjectFromAction`** (`actions.ts`): one function, called by both its RPC method and its tool.
- **`readThreadLinks`** (`threads.ts`, inline, 24 lines): RPC only.

What making them thin would take:

- One operations function per subject next to its front doors, as `correspondenceActions` does: `projects.change` (the `changeProject` branches and answers), `threadLinks.read`, people operations for read, portrait, list, resolve and relationships, and plugin-request operations for submit, outcome and commit state.
- About 30 RPC handlers, 10 tools and 5 CLI commands rewritten to parse, call, format.
- A test of each handler's answers before it moves: the byte comparison below does not cover answers.
- The `changeProject` done path after the owner decides whether a tool marking a Project done archives its threads, so it moves once.

## Front doors that differ today

Kept exactly as they are:

- `gtd_change_project` with status done does not archive linked threads; the `changeProject` RPC does.
- `startAreaRelationshipReview`: the RPC always applies; the tool is read-only unless asked to apply, and answers a thread link.
- `listPersonRelationships`: the RPC and the tool use different error words.
- `changeNoteAction` offers undo and words `nested_actions` as `unavailable`; the action tools do neither. `changeAreaAction` offers no undo.
- `createProject`: the tools generate an operation ID and answer it.
- `associate`: the RPC answers null; the tool answers the thread, Project and a thread link.
- A person's bio: the tool drafts, reviews and saves in one call; the panel uses two RPC methods.
- `listProjects` and `listAreas`: the RPC's cursor owner is `rpc`, the tool's the calling thread.

## Dead code removed

None found. Every function is reached from a registered entry point.

## The offline test

[044](044-gtd-todo-edit-taken-in.md#known-gaps) left a gap: the offline test's synthetic host had no personal Project, so starting a thread from an action stopped before it committed, and the test never saw the delivery it wakes. The test host now has a personal Project and a title helper that is unavailable. The scenario requires that `startActionThread` commits the action *in progress* with Obsidian refusing, that it makes no Obsidian call before the commit, and that the delivery it wakes calls Obsidian only afterwards. Moving one Obsidian call before the commit fails it. Test files touched, all for this: `features/offline.feature` (one line), `features/step_definitions/offline.ts`, `features/support/offline.ts` and `features/support/installation.ts`. No other test changed; tests importing `formatProjects` and `formatAreas` from `server.ts` still do.

## What stayed the same

Compared with the plugin built before the slice, by capturing every registration in a fake host:

- Agent tools (names, descriptions, parameter schemas, presentation) and their registration order: identical.
- The RPC contract and method names, the CLI and its order, schedules, services, mention providers and settings: identical.
- The startup trace (shutdown hooks, schedules, services, events, hooks, mention providers, the RPC registration, configuration, the CLI): identical. The RPC handler object's keys now follow the modules, so they are compared as a set.
- The agent configuration: the same 46 tools, skills and instructions. Its tool order is now the registration order, from the same list. BB uses it only as a set: agents see a plugin's tools in registration order, filtered by the configuration, so no agent sees a change.
- The offline classification table: unchanged, 103 entries (55 RPC, 46 tools, 2 mention providers). Slice 8's figure of 101 predates `readInStep` and `gtd_read_in_step`, which the table lists as *shows*.

## Size

`server.ts`: 2,273 lines before, 49 after; its largest function is `plugin()` at 21 lines. The largest module is `server/people.ts` at 311 lines. The largest function inside the modules is `runProjection` at 42. Each registration module is one closure over the composed dependencies, as GTD keeps state per plugin instance: `personSurface` 290 lines, `projectSurface` 265, `oneTimeImports` 259, `actionSurface` 225, `threadSurface` 216, `inventorySurface` 189, `obsidianSync` 187, `gtdCli` 154, `areaSurface` 126, `compose` 120, `correspondenceSurface` 74.

Non-test GTD source (`.ts`/`.tsx`) was 13,964 lines and is 14,331, counted in two parts:

- **Structural** (import statements, re-exports, type declarations, module signatures and the destructuring of the composed dependencies): 829 → 1,062. Import lines went from 56 in one file to about 210 across 15 modules.
- **Everything else**: 13,135 → 13,269 (+134):
  - blank lines +38: separators in the new files;
  - comments +48: a doc comment on each new module and boundary, and the cycle comments;
  - code +93: each module's list of what other modules use, signatures that wrap, the 46-name tool list (8 lines), the collecting view (4), the late-bound cycle (3) and `answerTool` (12), less 35 tool lines `answerTool` saved.

No handler's logic grew.

## Review

An independent read-only review compared every moved line, schedule, import and shutdown step with the code before:

- **Reload 1** (settings, write admission, imports, sync, schedule): no behaviour difference. It traced each of the 11 jobs and each of the six imports, old line against new.
- **Nit, fixed:** the conversation and listing stores had come to create their tables before the ownership adapter. The tables are unrelated and none of the three reads another's, but the original order is restored.
- **Nits, left:** two in the offline test's support code. `projectionAfter` compares the job's start with the wall clock, which holds because the offline installation injects no clock. `offlineInstallation` merges its options shallowly, so a caller passing its own SDK or dependencies would lose the stubs. No caller does either.
- **Pass-throughs removed:** the schedule's `run` and its nine-field bag of minute work; the schedule now takes what its minute body runs. **Kept:** `importBoth`, which names the first-start order.

- **Reload 2** (registration modules, the ordered tool list, `answerTool`): no behaviour difference. It compared each handler's parsing, refusals, answer shapes, error words, log lines, transactions and order of effects, and each tool's schema and description.
- **Nit, fixed:** the fixed refusals `answerTool` returned were one shared object per tool. Each refusal is now a fresh answer.
- **Nits, left:** a tool missing from the ordered list would not register. The offline classification test already fails on that, so there is no runtime check. The tools now register after the RPC methods instead of between them. Agents see the same tools in the same order, and nothing reads between the two.
- **Pass-throughs removed:** six fields of the composed dependencies that no module read. **Kept:** the dependencies and clock passed to `compose`, which are the test seams, and the ordered tool list in `server.ts`, which registration and the agent configuration both read.

## Rendered review

The panel did not change: the app bundle is untouched, and the rendered review stubs GTD's RPC methods in the browser, so the moved server code is not on its path. The review was run in a disposable BB with synthetic data at 1280 and 390 px, twice on the build before the slice and twice on the build after it:

- **`test/rendered-review.mjs`, every mode:** the same 54 checks pass on both builds, with the same 204 screenshots. One run of the build after failed at the sidebar step while the disposable server was refusing connections; its rerun passed. Screenshots differ between two runs of the same build: run times, operation IDs and capture timing. Every screenshot that differed between builds but not between runs was inspected. Each difference was in BB's own chrome (the footer's usage icon, a rail icon's shade, the shelf edge at 390 px), and GTD's page content was identical.
- **`test/rendered-flow.mjs` and `test/rendered-in-step.mjs`:** pass on both builds.
- **The `flow-history,person-avatar` modes and `test/mention-rendered-review.mjs`:** fail on both builds, the same way. Both failures are in the review harness, not the product. Neither disposable environment fills GTD's copy:
  - The People modes need Obsidian Desktop to list the vault. [039](039-gtd-people-pages-read-gtd-copy.md#rendered-review) recorded them failing before slice 5. Run again today, they also fail at the commit before slice 2's switch to the catalog, on an earlier assertion.
  - The mention review passes at the commit before [036](036-gtd-projects-normal-update.md)'s "Serve GTD Projects only from the catalog" and fails from it on. Its stand-in Obsidian gives GTD no catalog to import, so the menu reads an empty copy.
  - On the running server, the mention search answers GTD Projects and Areas.

## Go-live

The slice went live in two reloads through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. Before each reload: a database backup and vault checksums, a check that no Inbox Zero review was in progress, a trial of the build before and the build after on fresh copies of the live database and vault through one full audit rotation, and a capture of every GTD page an agent or the panel reads. After each reload only reads were made.

**Reload 1** (settings, write admission, imports, sync, the schedule, the offline test):

- The trials matched apart from one timing figure in a log line: 13 passes, every schedule ran, no list, count or vault file changed and nothing was written.
- After the reload all 321 captured pages were identical and the in-step read was the same. Every job ran with the same coverage and none was overdue. The hourly history job ran at the next hour. The one-time imports job did not run, as before: it only runs while an import is outstanding.
- A session started after the reload received the same 46 GTD tools in the same order. No vault file changed and no new warning appeared.
- This reload went live before its independent review. The review, read afterwards, found no behaviour difference.

**Reload 2** (registration modules, the ordered tool list, `answerTool`):

- GTD was in use between the reloads, on reload 1's code. The owner's changes through GTD wrote 13 Project notes, and a note moved in the vault held one Project until GTD caught up. The reload waited until GTD was quiet.
- The trial of the running build and the new build on the same fresh copies matched apart from one timing figure.
- `main` had moved on with Obsidian and YNAB changes. The task's commits were rebased, GTD's files stayed as tested, and the checks and the byte comparison were run again.
- After the reload all 321 captured pages were identical and the in-step read was the same. Every minute job ran with the same coverage and none was overdue. No vault file changed after the reload, GTD wrote nothing, and no new warning appeared.
- The loaded build is byte for byte the build that was compared. BB lists the same 46 GTD tools in the same order. A session started after the reload received the same 46 tools in the same order. The hourly history job ran at the next hour.
