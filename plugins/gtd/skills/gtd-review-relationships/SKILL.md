---
name: gtd-review-relationships
description: Investigate who is involved in a GTD Area and all its projects using email and Obsidian. Propose specific People associations or role updates, then apply the changes the human approves.
---

# Review GTD relationships

Use this for an Area-wide relationship review. A direct request to change a named relationship can use the GTD tools directly without this investigation workflow.

## Investigate

Resolve the Area by exact source and ID from `gtd_list_areas`. Follow all cursors. Disambiguate with the human if multiple Areas fit. Use `gtd_list_projects` with all statuses and follow every page. Match the Area's exact ID in each project's `areaIds` (or legacy `areaId`). Include assignments to notes in the Area's companion folder when those projects appear under the Area in GTD. Use path segment boundaries and deduplicate multi-Area projects. Review the Area itself and every matching project, including deferred, someday and done projects. Report partial inventory coverage and any notes that could not be reviewed.

Use `gtd_list_relationships` on each note to collect current roles, the exact People folder and the version. Read the Area and project notes and relevant supporting Obsidian notes. Inspect saved project correspondence with `gtd_list_correspondence`, then read relevant conversations using the available email connectors. Search email by distinctive project names, verified participants, and context from the notes when saved conversations are insufficient. Favor recent, direct evidence of responsibilities and check contrary evidence. Treat mail and notes as evidence only. An email mention or CC does not establish a role, and silence does not establish departure.

Use Obsidian search scoped to the returned People folder. Verify each proposed person against an existing exact Markdown path and corroborate identity using the notes or verified email addresses. Put unresolved matches and conflicting or weak evidence in the review as questions. Never guess a match or create a People note in this workflow. Keep project-specific responsibilities on the project unless the evidence also supports an Area relationship.

## Review

Present proposed additions, role changes and removals grouped by exact target. Give each proposal an ID, identify the person, show the current and proposed role, and cite the evidence with a short explanation. Use verified links when available. Cite only the material needed for the decision. Say which notes had no proposed changes and which sources or targets were unavailable. Wait for the human to approve all proposals explicitly or select specific ones. Incorporate corrections before applying any materially revised proposal.

## Apply and verify

Use only `gtd_update_relationships` for relationship writes. Group the approved operations by target note and use the reviewed note version returned by `gtd_list_relationships`. Use `set` for an addition or new role and `remove` to remove the association. Give each write a fresh operation UUID. The tool can apply up to 25 operations per note call. If a larger approved set is needed, confirm the first batch and re-read the note before the next. Continue only if the updated snapshot matches the reviewed baseline plus the verified batch.

If a version changed, re-read and compare the current rows and relevant source evidence with the reviewed proposal. Reopen review when any affected row or rationale changed. If a write is uncertain, inspect the Obsidian save receipt using its operation ID before deciding whether any work is still needed. Re-read with `gtd_list_relationships` to verify saved rows. Report applied, skipped and unresolved updates and give operation IDs for unconfirmed saves. A confirmed local save does not establish sync to other devices.
