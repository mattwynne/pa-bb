# 12. A note can show part of a list GTD owns

Status: accepted.

Follows [ADR 0010](0010-apply-gtd-project-changes-at-commit.md) and [ADR 0011](0011-show-gtd-from-its-own-copy.md). First applied to a Project's archived conversations in [Plan 043](../plans/043-gtd-archive-never-refused.md).

## Context

GTD owns some lists that grow without end, such as a Project's archived email conversations. The note GTD projects them to has limits of its own: Obsidian reads and writes a section of at most 16,000 characters. Refusing a change because the note cannot show it makes GTD's own list as small as the note. Writing a note that cannot be read again would stop every edit from being taken in.

## Decision

Where the note shows part of a list GTD owns, every comparison with the note is made against what GTD last showed there, and nothing GTD holds outside it is changed by the note.

- GTD chooses which part the note shows with one rule. The projector writes that part and records it as what the note shows.
- A take-in is the note's lines as read, after everything GTD holds that the note did not show. A line the owner removes from the shown part removes that item. A line the owner adds is added. An item outside the shown part is never touched.
- After a take-in that changes what the rule would show, GTD writes the note again.
- Pages and read tools show the whole list from GTD.

## Consequences

- The note is not a full copy of GTD's list. The page and the note can differ in order as well as length; each plan says how.
- If what GTD recorded as shown ever differs from what the rule would give, a take-in keeps too much rather than too little.
- Any later list that the note shows in part uses this rule. Lists the note shows whole keep ADR 0010's end-state comparison unchanged.
