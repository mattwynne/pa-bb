# 047 — GTD: two rendered review modes run again; an agent can start a thread for an Area

**Status** · Delivered and running on local-path BB. Part 1 changed test code only; Part 2 is live. Follows [046](046-gtd-projects-and-thread-links-one-operation.md).

Two unrelated small fixes, in separate commits.

## Part 1: the `flow-person` and `mention` rendered reviews

### Where they broke

- **`flow-history` has never passed here.** It fails at the commit that added it (`2628fc0f`), at "Startup collects with the view closed". Its fixture wrote the notes after GTD's import, and GTD's first-start import cannot read a vault in the disposable environment. The real Obsidian plugin lists a vault only through Obsidian Desktop, which that environment cannot start.
- **`person-avatar` broke at `d103b92f`,** "Show People from GTD's own copy of each profile". It passes at the commit before. From then on the People page reads GTD's copy, which the review never filled, so the page heading never appeared.
- **`mention`** waited on today's build for an import that reported the vault incomplete. Its inline stand-in for Obsidian did not list folders or answer the ownership reads.

### How each mode gets its data now

All three modes now get their data from the same stand-in for Obsidian. Its answers live in one module, `features/support/obsidian-stand-in.ts`. The scenarios' synthetic installation calls it, and so does a small test plugin (`test/obsidian-stand-in-plugin.ts`), which the rendered reviews install in place of the Obsidian plugin. That plugin answers from a synthetic vault folder on disk.

GTD fills its copy through its own first start: the review selects the vault, reloads GTD and waits until the catalog reports the imports done. Nothing writes GTD's database directly, and no door exists only for the test. The review reads IDs from `bb gtd projects --json` and `bb gtd areas --json`.

### What each mode asserts

- **`mention`** (1280 and 390 px). The composer's mention menu offers a Project, an Area with a note, and an Area that is only a folder, all from GTD's copy. Sending resolves the context, and the detail links open the right pages. The stale-send step was removed.
- **`flow-history`** (1280 and 390 px). The first start after the import records the day's sample with no view open: 1 to do, 1 in progress and 1 done overall, and 0, 1 and 1 for one Area. A reload keeps that sample. The chart's states, filters and keyboard checks are unchanged. The fixture's write-after-import path was removed.
- **`person-avatar`** (1280 and 390 px). GTD writes the Person ID into the People note. GTD checks each People note's version every five minutes and once after it starts. So the setup reloads GTD through BB, as an owner's reload would, and waits until GTD's copy holds the note with its ID. The 390 px pass does the same after it puts the note back. On the page, saving a photo is checked from the stand-in's record of what GTD sent: exactly one save, its method, the hashes of the photo and its source page, and the note version GTD held. A bio save after the note changed in the vault must send the draft at the old version, be refused, leave the note as edited and say so on the page. The final bio save sends the bio's hash at the edited version. Checks on Obsidian's file format were removed, and the review prints categories and hashes, never content.

### It can fail

Each break was made in a scratch copy of the product and was not committed:

| Break | Where the review went red |
| --- | --- |
| Mention search returns nothing | `mention`: the GTD projects group never appears in the menu |
| No samples are recorded | `flow-history`: "Startup collects with the view closed" |
| The person page omits the bio | `person-avatar`: the saved bio never appears on the page |
| A refused bio save is shown as saved | `person-avatar`: "Nothing is saved: the page says so". GTD sent the old version and the note kept its edit, but the page claimed the save |

### Runs

All runs below were in a disposable BB on today's build, after the review fixes:

- The default run passed, covering every mode except `flow-history` and `person-avatar`, at 1280 and 390 px (54 checks).
- `flow-history,person-avatar` passed in 51 s, `person-avatar` alone in 46 s, `flow-history` alone in 31 s and `mention` in 32 s, counting from the disposable BB's start, after install and build. Before the setup reloaded GTD, it waited for the five-minute version check, and `flow-history,person-avatar` took 715 s.
- `native-refresh` was not run (see the gaps).

The unit suite, the scenarios and the panel tests pass.

One older answer test from [046](046-gtd-projects-and-thread-links-one-operation.md) failed once in five runs while a rendered run loaded the machine. It is `test/project-doors.test.ts`, "before the import every door says what it waits for", and it failed in 3 of 8 runs when four suites ran at once. It pinned the inventory refusal's log line with an elapsed time of 0 ms, and on a busy machine that time was 1 to 6 ms. It now masks that figure, as it already masked the correlation ID; nothing retries it. Eight parallel runs then passed.

## Part 2: `gtd_create_area_thread`

The panel's Area **+** calls `newAreaThread`. An agent now has the same operation as a tool, placed right after `gtd_create_project_thread`. As [ADR 0014](../adrs/0014-one-operation-every-front-door.md) requires, both doors call the one `start` with `{ kind: 'area' }`, and the handler only parses and formats.

- **Input:** that of `newAreaThread`, the source, Area ID, `requestId`, and an optional title and summary. The title's description says it defaults to the Area's title. `newAreaThread`'s own schema is unchanged.
- **Answer:** `{ threadId }`, as the panel gets.
- **Refusal:** "Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically or use a new requestId to bypass uncertainty.", with the log line `warn GTD thread_create unconfirmed`, as for the Project tool.

`test/thread-doors.test.ts` pins both doors side by side, through the registered RPC method and tool:

- Each door starts the same thread for the same input, differing only by request. That covers the default title, a given title and summary, and an Area that has a folder and no note, by its ID.
- An Area named by its old note path is linked by its Area ID.
- Both doors refuse an Area folder's bare path, a Project, an unknown Area and another source. Both also refuse before the import.
- One request starts one thread whichever door repeats it, and a request reused for another Area or for a Project is refused.
- A thread whose reply was lost is found again by its request through either door.
- Schema refusals, a cancelled call and a failed spawn are pinned with each door's exact words and log lines. No title appears in the logs.

The scenario "An agent starts a thread for an Area, as the panel does" is in `features/areas.feature`.

Compared with the build before, by capturing every registration in a fake host, the one difference is the new tool: its registration, and its row in the offline classification table. The table now has 104 entries (55 RPC, 47 tools, 2 mention providers), plus 17 CLI rows. The other 46 tools are identical and in the same order.

## Size

Non-test GTD source went from 14,412 to 14,418 lines. The 6 lines are the tool's registration in `server/threads.ts`. The tool list in `server.ts` changed one line in place. Part 1 changed test code only.

## Known gaps

- Nothing checks that the stand-in answers as the real Obsidian plugin does.
- No test runs GTD against the real Obsidian plugin for saving a person's photo or bio.
- The review intercepts the photo search, so it does not show what a real search right after the import does before GTD's copy has taken in its own ID write. The setup reloads GTD so that its version check takes the write in.
- `native-refresh` needs Obsidian Desktop, which the disposable environment cannot start. It was not run.
- `flow-history` checks the startup sample against GTD itself. Its chart states still come from intercepted answers.
- `person-avatar` still intercepts several of GTD's methods in the browser. These are the photo search, the first bio draft, and the lists behind the People directory, the Relationships tables and the Area page. With Obsidian disabled, its checks on those lists therefore test the page, not GTD. Saving a photo chosen from search results is not tested; the save that is tested uses an uploaded file. What GTD itself answers is the person page, its photo, both saves and the second bio draft.
- No rendered check now covers BB refusing to send a message whose mentioned Area has become unavailable. The stale-send step was removed; the mention provider's own recheck is still tested in `test/host.test.ts`.

## Review

An independent read-only review covered both parts. It found no defect in either. It confirmed these points:

- The tool and `newAreaThread` call the same `start`, with the same workflow and lock, and differ only in where the cancel signal comes from and in the refusal's words.
- Neither door can start a thread for the wrong Area or with a wrong default.
- The bio-save checks depend on GTD.

It found these test gaps and nits:

- **Fixed: the source page.** The photo save checked only that a source page was sent. The stand-in now records a hash of it, and the review compares that hash with the page that was typed in.
- **Fixed: one save per step.** Only the last save was read, so a repeated save would have passed. Each step now checks that exactly one save was sent, and the refused bio save checks the hash of the draft it sent.
- **Fixed: `flow-history` alone could pass on the hourly sample.** The People wait ran in flow-only runs too, and it could last past minute 10 of the hour, when GTD's hourly job also records the sample. That wait now runs only with `person-avatar`.
- **Fixed: the tool's failed spawn never reached a spawn.** The pending request from the panel's failed spawn refused it first. The test now fails a spawn for each door separately, and pins that the pending Area is refused before spawning. It also now pins finding a thread whose reply was lost, by its request, through either door, for Area threads.
- **Recorded as gaps above:** the methods `person-avatar` intercepts, and the removed stale-send check.
- **Nits, fixed:** the mention review now says that the Project's ID is the one in its note, and the README no longer says both tools share `newThread`.

## Go-live

Part 1 is test code, so it needed no reload. Part 2 went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. It adds no table, stored shape or write path.

**Before the reload:**
- A database backup and checksums of the Areas, Projects, People and Contexts folders were taken, and the way back was recorded.
- No Inbox Zero review was in progress, and GTD had written nothing for over two hours.
- Every Project, Area and person page, 321 in all, was captured as counts and section states.
- The loaded build is byte for byte the build that was compared.

**After the reload, reads only:**
- All 321 pages were identical, and the in-step read was the same.
- Every minute job ran after the reload with the same coverage, and none was overdue. The hourly history job ran at its next hour. The one-time imports job does not run once the imports are done, as before.
- A session started after the reload received 47 GTD tools: the same 46 in the same order, with `gtd_create_area_thread` after `gtd_create_project_thread`.
- No vault file changed, and no new warning appeared.
