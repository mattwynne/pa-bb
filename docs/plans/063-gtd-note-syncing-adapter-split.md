# 063 — The note-syncing adapter, split by what each part does

**Status** · Delivered and running on local-path BB.

GTD keeps the Actions of each Project and Area in its own database and shows them in the TODO section of the Project's or Area's note. One file did all of that: `adapters/project-action-ownership.ts`, 1,282 lines in one closure. Plans 058 to 062 each added to it, and the last three added rules that decide what the minute looks at, when an edit has settled and when GTD writes its own change. Those rules sat between Obsidian calls and database writes, so they could be tested only through scenarios.

This slice splits it, with no change of behaviour. The rules are now plain objects in `application/` with tests of their own. The rest is split by what each part talks to. Reads, writes, holds, logs, retries, waits and what is remembered are the same, in the same order.

## What the file was

One closure, made once at start, holding everything below and all of its memory:

| Part | Lines |
| --- | --- |
| Imports, schemas, the minute's constants and small helpers | 111 |
| Set-up: the owner registry, the request table, the Action application, the owner lock, the Obsidian call | 44 |
| Vault access: the selected folders and Obsidian's grant | 54 |
| Reading one owner's note | 40 |
| The folder listing and its identity rules | 74 |
| Taking in an edit to a note's TODO section | 52 |
| Saves and their receipts | 66 |
| The delivery for one owner, and holding it | 78 |
| GTD's own Action changes from pages and tools | 106 |
| Owner status | 16 |
| Binding an owner to its note, and rebinding it | 89 |
| The one-time Project and Area imports | 144 |
| The guarded SDK other parts of GTD write to notes through | 42 |
| The listing cache | 21 |
| The minute's look | 206 |
| The batch delivery and the on-request sync | 59 |
| The scheduled minute | 76 |

## What it is now

### Decisions, in `application/`

Plain objects made by a factory. Each holds its own memory in private maps, takes plain values (owner IDs, note versions, section digests, hold names, counts) and has no Obsidian call, no database call and no clock of its own: `now` is passed in. Nothing exported reaches the maps. A fresh object is the only way to forget everything, and a reload makes a fresh one. Each has a test that a fresh object knows nothing.

| File | Lines | Its one reason to change |
| --- | --- | --- |
| `minute-batch.ts` | 42 | The minute's batch order (edited notes, settled notes, GTD's own writes, then the rotation's page), the front-of-batch cap and the rotation's page (two names, both 16), and where the rotation resumes. The out-of-step view's page estimate now takes the rotation's page from here. |
| `todo-look.ts` | 138 | What the look remembers of each note and decides from a version and a TODO section: examined, settling, queued, held, the matched version; the 45 s at a later look before a changed section is taken in. |
| `own-writes.ts` | 68 | Which owners GTD writes its own changes to at a look: oldest first, who may be written, the cap of 8, a note gone tried once, a changing note or no answer retried once then left. |
| `change-check.ts` | 65 | When the minute checks every note's version: the folder counter's patience of 3 and its log events, whether a check is due, 200 notes and 10 s a minute, failed and recovered. |

`test/action-layering.test.ts` already holds `application/` to relative imports of `domain/` and `application/`, so these files cannot reach Obsidian, the database or Node's crypto.

### Doing, in `adapters/`, split by what each part talks to

| File | Lines | Its one reason to change |
| --- | --- | --- |
| `project-action-ownership.ts` | 80 | Composition only. Builds the parts in the old order, so the request table is still made before the Action application. It holds the owner lock and returns the same object as before. |
| `vault-access.ts` | 84 | The selected vault folders and Obsidian's grant for them, with the grant asked again at most every 5 s. |
| `owner-notes.ts` | 68 | Obsidian's reads of one owner's note: its version and TODO section, its identity, its first open task, the receipt of a save. |
| `owner-inventory.ts` | 139 | The folder listing owners are checked against, its identity rules (plans 059 and 060), and the listing cache. |
| `owner-actions.ts` | 177 | GTD's own Action changes for an owner and their request record. Talks to GTD's database only. |
| `todo-delivery.ts` | 251 | The delivery for one owner under its lock: take in the note's TODO edit, write GTD's list back, settle a save from its receipt, hold with the reason. Keeps the versions read while a minute is open and the owners left for the next look (since plan 064, only the owners left for the next look). |
| `owner-binding.ts` | 137 | Which note each owner is bound to, owner status, and binding and rebinding an owner when the projection moves or makes its note. |
| `owner-imports.ts` | 186 | The one-time Project catalog and Area imports. |
| `guarded-writes.ts` | 98 | The SDK the rest of GTD writes to Obsidian through, which refuses writes that could break an owner's note. |
| `todo-audit.ts` | 96 | The audit of a batch of owners: a listing checks identity, then each owner's delivery runs under its lock. Also the on-request `sync`. |
| `todo-minute.ts` | 244 | The scheduled minute: reads Obsidian's change signals for the look, asks the four decision objects, runs the batch through the audit and logs the minute's lines. Makes and keeps the three memories and the rotation's place. |
| `owner-holds.ts` | 16 | Shared words: the hold error and how a failure becomes a hold reason. |

Two small moves were forced. `ownerKind`, `bindingOf` and the `OwnerKind` type went to `project-action-registry.ts`, as functions of its types. `digest` went to `core/digest.ts`, so every part hashes the same way.

The minute's change signals (the folder counter, version and TODO-section comparison) were to be their own file. They stayed in `todo-minute.ts`: the minute is their only user, and they work directly on the minute's look and check memories. Each memory has one owner and a reload clears them all in one place:

| Memory | Owner |
| --- | --- |
| Examined, settling, queued, held and matched versions; the look count | the `todoLook` object, made by `todo-minute.ts` |
| Waiting, tried and retry for GTD's own writes | the `ownWrites` object, made by `todo-minute.ts` |
| The counter last checked, the check's place, the counter's misses | the `changeCheck` object, made by `todo-minute.ts` |
| The rotation's place | `todo-minute.ts` |
| Versions read while the minute is open; owners left for the next look; when an identity hold began | `todo-delivery.ts` (since plan 064 the minute keeps its own record of versions read, made fresh each minute by `todo-minute.ts`) |
| The listing cache | `owner-inventory.ts` |
| The grant cache | `vault-access.ts` |
| The owner lock | the composition root |
| Writes under way to an owner's note | `guarded-writes.ts` (removed in plan 064: nothing read it) |

### How the parts depend on each other

Each part is given only what it uses, as named functions or a narrow object. None is given the whole set, and none reaches back into the composition root. An arrow means "is given something from":

```
vault-access    -> (nothing)
owner-notes     -> vault-access
owner-inventory -> owner-notes
owner-actions   -> (the registry and GTD's database only)
todo-delivery   -> owner-actions, owner-notes, vault-access, [noteFields]
owner-binding   -> todo-delivery, owner-inventory, owner-notes, owner-actions, vault-access, [lock]
owner-imports   -> owner-binding, owner-actions, owner-inventory, owner-notes, vault-access
guarded-writes  -> todo-delivery, owner-notes, owner-actions, [lock]
todo-audit      -> todo-delivery, owner-binding, owner-inventory, vault-access, owner-actions, [reproject], [lock]
todo-minute     -> todo-audit, todo-delivery, owner-actions, owner-inventory, owner-notes, vault-access, [lock]
all of them     -> owner-holds (shared words)
```

There is no cycle between the parts. Two callbacks passed at composition break the two cycles that would otherwise go through code outside this file:

- **`noteFields`**, given to the delivery: the take-in of an Area or defer date typed into a Project note (plan 058). The take-in writes through the guarded SDK, which needs the delivery, so the delivery cannot be given the take-in itself.
- **`reproject`**, given to the audit: sending an owner whose note has gone back to the projection. The projection calls back into the binding to rebind the owner.

The owner lock, `serial`, is passed down from the root, not owned by any part.

### The layering rule

[ADR 0003](../adrs/0003-layered-hexagonal-testing.md) writes down that decisions belong in the core and that dependencies point inward, and a test enforces it for GTD's `application/`. The rules this slice followed for splitting an adapter are not written down in `docs/`: split by what each part talks to, give each part only what it uses, break a cycle with one callback at composition, and fold a file under about 30 lines with a single user into that user. They are stated here only. No ADR was written.

## What did not change, and how it was shown

- **The existing suite, unedited:** 314 unit tests and 451 + 72 scenarios pass at every commit. The only test file added is `test/minute-decisions.test.ts`; no existing test or scenario changed.
- **Direct tests, 25**, one or more per rule from plans 058 to 062: the batch order and both caps, no owner fetched twice, the rotation's resume, the settle wait of 45 s at a later look and its restart, typing elsewhere in the note, a held note, a gone note, a matched version tied to GTD's record, the cap of 8, tried once and left, retried once and cleared on success, the counter's patience, the check's paging and failure, and for each object that a fresh one (a reload) knows nothing.
- **Tools, RPC, CLI and classification:** every registration captured in a fake host, before and after. The agent tools, the RPC methods and contract (48), the CLI's 17 commands with every help text, the schedules and the offline classification table (98 lines) are byte-identical.
- **Same-behaviour trial on copies.** The build before and the final build ran in a fake host over the same fresh copies of the owner's GTD database and of the vault's Areas, Projects, People and Contexts folders: 173 Project and Area notes. Both runs used one fixed clock and counted IDs, so two builds that behave alike write the same bytes. The steps were:
  - two rotations of 13 looks each;
  - a tick in a Project note and one in an Area note;
  - a line cut, a look, then the line pasted;
  - an Action added and one ticked through GTD's tools;
  - the owner's tick while GTD rewords another line in the same settling note;
  - then 11 quiet, 11 writing and 11 checking minutes.

  After each step these were identical between the two builds:
  - every table's row count and hash;
  - the vault's checksum list;
  - the out-of-step view;
  - the logs with times removed;
  - each look's sequence of Obsidian calls (operation and count);
  - each look's order of locking and releasing owners, with IDs replaced by their position.

  The trial ran again with the two builds in the other order, on a fresh copy, with the same result.
- **Every-minute job times** in the same trial, 11 runs of each kind (milliseconds, median and range):

  | Minute | Before | After |
  | --- | --- | --- |
  | Quiet | 198 (177–220) | 208 (180–226) |
  | Writing | 201 (194–246) | 214 (198–311) |
  | Checking | 224 (202–235) | 229 (207–241) |

  Run the other way round, the build that ran first was again the faster one: quiet 192 after against 205 before. The difference comes from run order, not the build.
- **Inbox Zero's own tests**, unedited, against both builds: 6 scenarios, 37 steps and 72 node tests, passing, in both.
- **Rendered review.** One default run of the build before and one of the final build, every page at 1280 and 390 pixels wide. Both passed every check, with the same 221 files, identical accessibility text, an identical result and a checks log that differs only in its evidence folder. No page changed, so pixels were not compared.

## Faults found and left

The brief was no change of behaviour, so these stayed exactly as they were. [Plan 064](064-gtd-adapter-split-faults-closed.md) closed all three.

1. **A record of writes under way that nothing reads.** The guarded SDK adds each write to an owner's note to a set and removes it after, but nothing reads the set. A later fix removes it, or uses it if it was meant to stop something.
2. **A delivery outside the scheduled minute adds to that minute's memory.** While the minute is open, a rebind from a projection woken by a page or a tool delivers outside the minute's batch lock. That delivery's version is added to the minute's record of versions read, and plan 058's take-in of an Area or defer date runs for that owner. It is under the owner's lock and reads the right version, so no harm has been seen, but it ties the minute to deliveries that are not its own. The method is now named for what it does: `addToOpenMinute` in `todo-delivery.ts`. A later fix gives the minute its own record, passed to the deliveries in its batch, and runs the take-in only from them.
3. **One read too many after a held read.** When a settled note is read and the read is held, the look remembers the TODO section it queued, not the one the delivery read. If he typed in between, the note is read once more for nothing at a later look. A later fix has the delivery return the section it read, and the look remembers that one.

One fault was closed without a change of behaviour. The rotation's page of 16 was written twice, once in this file and once in the out-of-step view's estimate. The view now takes it from `minute-batch.ts`. The status and sync page of 16 keeps its own name, because it is a different fact.

## Size

Non-test GTD source is 18,336 lines, against 17,713 at the slice's base (+623), counted as in plan 058: `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd` outside `test/`, `features/`, `docs/` and `skills/`. This is the method plans 058 to 062 used, and the base matches plan 062's 17,713. A first count for this slice took only `.ts`, `.tsx` and `.mts` files outside `test/` and `features/`, which gave 17,133 and 17,756. The difference is the pages' stylesheets and scripts, which this slice does not touch, so the change is the same. Plan 058's method is the one to use from here on.

- **New behaviour: 0.**
- **Imports: +115.** Each part imports what it uses.
- **Port declarations and wiring: +191.** Each part's signature with the narrow types it is given, the root's composition, and each part's returned object.
- **Everything else: +317.** Of this, +190 is each part's header and the comments on the decision objects' methods. The other +127 is the decision objects' method boundaries and the types they export.

The direct tests add 338 lines.

## Review

One independent, read-only review before going live. It compared every function in the old file with its new home, including error, abort, timeout and hold paths, and had the lock-order comparison. It found no change of behaviour, no state duplicated or no longer cleared together, no lock or transaction whose extent changed, no decision object that reaches Obsidian, the database or the clock, no test weakened or lost, and no import cycle. Its findings, none of which changed the code:

1. **Nit: the minute reads the clock more often.** The old code read the clock only on the paths that started or checked a settle; the decision objects are given `now` on each call. Each value is read at the same point between the same awaits, and GTD's clock and the test clocks return the same value when read twice, so nothing changes. Left: giving the decisions `now` is the rule they follow.
2. **Structure: one page size became three names,** all still 16: the front of the batch, the rotation's page and the status and sync page. Changing one no longer changes the others. Intended; see [Faults found and left](#faults-found-and-left).
3. **Nit: the audit takes the status and sync page size from the binding part.** It is the only value one part imports from another, with no cycle. Left.
4. **Structure: the root keeps two small rules,** inside the two callbacks that break cycles: which owners get the take-in of an Area or defer date (a Project GTD keeps), and whether an owner whose note has gone goes back to the Area or the Project projection. Left at composition, where the cycle is broken. The first moves with the later fix to fault 2, done in plan 064.
5. **Structure: the delivery also keeps the minute's record and the identity-hold clock,** because the delivery writes them. Its header says so. Splitting it is the later fix to fault 2, done in plan 064.
6. **Nits: small repeated definitions,** such as the legacy-evidence type, the version schema and two type aliases. The listing's `audit` is renamed where the audit part has the same name. Left.

## The way back

The previous build runs unchanged on a database this build has used. This slice adds no table, column or setting, and its memory goes with the reload.

## Go-live

Went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. iCloud sync kept running and the Obsidian plugin was not touched. The live build was byte-identical to the one compared and tried.

Before the reload:
- no Inbox Zero review was running, and GTD had been quiet for over two hours;
- the GTD database was backed up and checked, and the vault's Areas, Projects, People and Contexts folders were checksummed;
- the catalog status, the catalog check and the out-of-step view were saved: in step, no holds, no owner with Action changes waiting to be written, nothing overdue; the catalog check reported 156 Projects with no problems.

The every-minute jobs, 15 minutes before and 20 after:

| Job | Before | After |
| --- | --- | --- |
| Listings | 48–93 ms | 49–130 ms |
| Projection | 90–115 ms, and 2.6–2.7 s twice, its inventory refresh | 95–146 ms, and 2.8–3.2 s four times, its inventory refresh |
| TODO audit | 0.88–1.7 s | 0.96–1.9 s, and 8.1 s on the first look, which checks every note's version as the first look after a start always does |

The start of every minute's run was recorded for 15 minutes before the reload and 20 after. All 36 started 4.1 to 4.2 s past the minute; none was skipped and none was late. The reload's own start-up run came between two minutes, and the next minute's run started on time. Memory pressure stayed under 1.6.

After the reload, by reads only, over 20 minutes, more than one full rotation (11 minutes):
- no Action, Project or Area changed, and GTD's Project journal has no new entry;
- no vault file changed, as no owner had Action changes waiting;
- no BB thread's archived state changed;
- the out-of-step view agrees, with nothing held, gone or waiting, and the catalog check reports 156 Projects with no problems;
- every job that runs each minute ran, and none is overdue; the hourly history job ran before the reload and is not due;
- GTD logged its three start-up information lines, once each, and no warnings;
- a fresh agent session was offered the same 48 GTD tools.
