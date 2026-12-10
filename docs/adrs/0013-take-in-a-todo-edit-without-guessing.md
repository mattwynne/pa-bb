# 13. Take in a TODO edit without guessing which action became which line

Status: accepted.

Follows [ADR 0010](0010-apply-gtd-project-changes-at-commit.md). First applied in [Plan 044](../plans/044-gtd-todo-edit-taken-in.md).

## Context

GTD keeps a Project's or Area's actions and follows the TODO section of its note. The scheduled audit compares the section with what GTD last showed there. A line that keeps its words keeps its action. When one line's words changed and nothing else moved, GTD has treated that line as the same action renamed. In any other edit where lines lost their words and new lines appeared, GTD refused the whole edit and held the actions. Nothing cleared that hold: the same refusal followed on every pass until the note changed again, while the words promised that GTD would try again.

## Decision

An edit to a TODO section is the owner's. GTD takes it in whenever it can read the section.

- A line whose words match an action GTD holds keeps that action. One line rewritten in place, with nothing else moved, keeps its action, as before, but only if GTD still has that action.
- Where GTD cannot tell which old action became which new line, it does not guess:
  - An old action with no line is removed, as a line the owner deleted is, unless GTD has changed it since the note last showed it. Then GTD keeps it and writes it back. The owner sees it beside their new lines and can delete it there.
  - Each new line with no match is a new action.
- A request GTD was still waiting to write is never applied to a different line. A waiting deletion whose line has gone needs attention.

## Consequences

- An action rewritten together with others gets a new identity. A thread started from the old action does not depend on it. Something that refers to the old action by its identity, such as Inbox Zero's follow-up on an action it added, needs attention.
- An edit can bring back an action GTD changed but had not yet written. GTD never loses a change it holds.
- A TODO hold that remains is one GTD cannot clear by itself, and its words say what clears it.
