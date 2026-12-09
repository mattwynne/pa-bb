# 036 — Ship SQLite-backed Projects through a normal GTD update

**Status** · Proposed.

## Outcome

Update the existing GTD installation through BB, open it, and carry on with every Project. Keep Project and Action IDs, BB links, settings, and existing daily workflows. GTD saves Project and Project Action changes immediately with Obsidian disconnected. Obsidian catches up on reconnect.

## Work

1. **Finish the Project commands.** Extend the code rehearsed in [035](035-standalone-gtd.md), including the local lifecycle changes through `97d4bef`. Cover creation, rename, Area assignment, Someday, Done and reopen, dated deferral and due reactivation, and ordinary Project Action edits. Use one application boundary for BB, agent tools, and scheduled jobs. SQLite commits the state, command outcome, [change journal](033-gtd-owned-state.md#sqlite-state-and-the-change-journal), and any delivery work in a single transaction. Keep SQLite and Obsidian behind ports. Preserve existing access to Project relationships and correspondence and keep existing linked-thread behavior available.
2. **Finish Obsidian delivery.** Reuse checked TODO saves and Project moves for the remaining commands, including creating the note for a new Project. Keep note and companion paths in the adapter. Retry interrupted delivery from verified evidence. A late receipt updates delivery and location only. A verified independent Obsidian move can enter through the normal status command. Existing Inbox Zero approvals that require an exact Obsidian save still wait for it.
3. **Make the upgrade automatic.** Use the supported BB update path and the existing configured vault. Reuse the checked import to seed SQLite and preserve legacy links and recorded outcomes. Activate the catalog only after a complete, verified import. Keep the previous catalog authoritative while import is incomplete, and resume safely after interruption or reconnect. Remove the operator flag and manual import command from the normal upgrade path.

## Acceptance

- Upgrade an existing installation through the normal BB update path. Check every imported Project and its Actions, IDs, status, deferral date, links, and settings. Interrupt the import, restart, and verify that retry preserves the same data.
- In BB and through agent tools, create a Project and edit its Actions offline. Rename it, defer and reactivate it, and mark it Done and reopen it. Verify journal entries and durable state after restart. Reconnect and confirm the Obsidian note and its Actions catch up under the same Project ID. Exercise an interrupted move, a late receipt after reopen, and the existing Inbox Zero save gate.
- Express the command behavior in a few executable Gherkin scenarios against the application. Use real SQLite and Obsidian integration tests for transaction, upgrade, and delivery guarantees.

**Done** means the reviewed release is loaded in the intended existing BB installation and the owner can use the Project workflow there. Record the running revision and a live check in the iteration ledger.

Areas, People, Context definitions, roles, and correspondence can gain SQLite ownership in later releases. Parallel Markdown TODO editing stays outside this iteration.
