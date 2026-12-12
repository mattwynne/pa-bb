# GTD design heuristics

These heuristics apply to the GTD plugin. They come from an example-mapping session about edits made in Obsidian flowing back into GTD, and build on the product-wide [design heuristics](../../../docs/design-heuristics.md), which this page illustrates with GTD examples.

The root idea: **GTD owns the model; Obsidian is a view of it.** Unlike plugins that use a provider as the source of truth, GTD keeps its own data and projects it into Obsidian.

## 1. Obsidian edits are requests against GTD's model

**GTD decides what an edit means, applies it, and projects the correct result back into Obsidian.**

A note moved, created or edited in Obsidian asks GTD's model to change. Anything in the vault that does not fit the model is repaired and flagged. It is never used to widen the model.

Ask: *What does this mean in GTD's model? If nothing, repair it and say so.*

> "It should just project it into the correct place in Obsidian according to its model."

Examples:

- Moving a project note into the Done folder runs the same Done command as the panel ([one intent, one command](../../../docs/design-heuristics.md#1-one-intent-one-command)).
- Creating a new project note runs New Project. Its sync finds that the note already exists and fills it in.
- Folder layout organises notes. It does not create nested Areas or extra statuses ([concepts come from the domain](../../../docs/design-heuristics.md#2-concepts-come-from-the-domain-not-from-storage-or-code)).

## 2. Identity makes the obvious behaviour safe

**Every Project keeps one identity from the moment it appears, so nothing GTD does to it is lost.**

- Assign a permanent Project ID as early as possible.
- Deleted is a recoverable state, not an erasure.
- A Project that returns restores the same Project with its history, never a duplicate.

Ask: *If the obvious behaviour is wrong, does the same Project come back intact?*

> "We should add the project ID as rapidly as possible."
>
> "Restore the original project."

Because of this, these safeguards against sync artefacts were removed ([do the obvious thing](../../../docs/design-heuristics.md#3-do-the-obvious-thing-when-the-mistake-is-recoverable)):

- treating an old value that reappears as stale;
- holding back a note that returns to Done after being reopened;
- sparing a busy thread;
- a second check before treating a note as missing;
- a special case for untitled notes.

## Other GTD examples

- **Show state.** A new Project shows Busy while it settles.
- **Report problems where they start.** An unexpected folder under Projects is flagged when it is created, not when a note is later moved into it.
- **One owner.** A Project's full correspondence archive lives in its own note, linked from the working project note ([the central idea](../../../docs/design-heuristics.md#the-central-idea)).
- **Size to the real setup.** GTD requires a local copy of the vault rather than working against a remote one.
