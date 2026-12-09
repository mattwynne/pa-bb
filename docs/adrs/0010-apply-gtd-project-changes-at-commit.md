# 10. Apply GTD-owned Project changes at commit

Status: accepted.

Supersedes the `applied` contract of [ADR 0009](0009-confirm-cohort-action-delivery.md) and the GTD-to-Obsidian handoff of [ADR 0008](0008-transfer-responsibility-at-mutation-acceptance.md) for Projects in the GTD SQLite catalog ([Plan 036](../plans/036-gtd-projects-normal-update.md)). Both remain in force for Obsidian-owned Projects and Areas.

## Context

ADR 0009 kept `mutationOutcome = applied` for an accepted Inbox Zero request until Obsidian confirmed the exact local save. Once GTD owns the Project catalog, Obsidian is a one-way view. Waiting for it ties every approval to vault availability and requires plans, receipts and move outcomes that GTD never reads back.

## Decision

For a Project in the GTD SQLite catalog, a command is `applied` when GTD has committed it to SQLite. This covers Project commands and the Project's Actions, whatever the caller. Inbox Zero's save-before-archive step is satisfied by that commit. Obsidian delivery is a projection of the committed state. GTD retries it until the vault matches and reports a Project whose note is not yet updated, but the outcome of the command does not depend on it.

## Consequences

- Inbox Zero can archive a message whose action is saved in GTD but not yet visible in Obsidian.
- GTD keeps no per-operation delivery records for Projects. Repeating a projection is safe because it compares end states.
- Requests that Plan 033 already recorded keep their outcome.
