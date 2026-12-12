# Product design heuristics

These heuristics guide product decisions across PA for BB. They were distilled from one design session about the GTD plugin, in which edits made in Obsidian flow back into GTD, and are expected to generalise to other plugins. The examples and the owner's words come from that session; where an example is specific to GTD, it says so. Heuristics that apply only to GTD live in the [GTD design heuristics](../plugins/gtd/docs/design-heuristics.md).

Each heuristic gives a rule, a short explanation, a question to ask when applying it, and the owner's own words.

## The central idea

**Every fact has exactly one owner; every other place it appears is a view of that owner.**

The owner is either the external service the fact came from, or the plugin that created it. Calendar events, mail and Drive files are owned by their services; a local copy PA keeps is a cache. GTD's projects and actions are owned by the GTD plugin; the notes in Obsidian are a view of them, and edits made there are requests to GTD. See [Keep your information where it belongs](vision.md#keep-your-information-where-it-belongs) in the vision, and the [GTD design heuristics](../plugins/gtd/docs/design-heuristics.md) for the worked example.

Because each fact has one home, everything else links to it rather than copying it: a person mentioned in a note links to their person record. Keep the whole record at its owner. Limits such as truncation or paging belong on views, never on the record, and an implementation limit must not silently become a product rule.

Ask: *Who owns this fact? Is this place the owner, a view, or an accidental copy? If something is truncated, was that a product choice?*

> "I think it's fine if we're maintaining our own local model of the world."
>
> "Always use a link to a person record."
>
> "Why is there a limit?"

## Product heuristics

### 1. One intent, one command

**Every way of doing something goes through the same application command, with the same side effects.**

A panel button, an agent tool, a CLI command and an edit made in another app are all front doors to the same operation. Never build a surface-specific second version; copies drift (see [ADR 0014](adrs/0014-one-operation-every-front-door.md)). In GTD, moving a note into the Done folder runs the same Done command as the panel.

Ask: *Which command already does this?*

> "The movement in Obsidian should be a signal to run the same done command through the application."

### 2. Concepts come from the domain, not from storage or code

**A plugin's model holds things the domain or the owner would name.**

How data happens to be stored — folders, file names, provider fields — organises it; it does not imply new concepts. A new concept needs the owner's explicit say-so. In GTD, folder layout had been read as implying nested Areas and an extra status, neither of which GTD describes.

Ask: *Can you point to it in the domain, or was it inferred from how the data is stored?*

> "This seems like something that's got into the code without me knowing about it."
>
> "It implies another status."

### 3. Do the obvious thing when the mistake is recoverable

**State the behaviour without "unless". If an "unless" guards a recoverable mistake, drop it.**

Safeguards that guess at what the person really meant add rules they cannot predict, to prevent mistakes they could easily undo. "Recoverable" has a precise meaning here: the same record comes back intact, with its identity and history, not a copy of it. Where that is not yet true, make it true rather than adding the safeguard. In GTD, several guesses about sync artefacts were removed in favour of running the ordinary command.

Ask: *Can you state the behaviour without "unless"? If the obvious behaviour is wrong, does the same record come back intact?*

> "Keep it simple, run the same done command."
>
> "We don't want to have a special case for that."

### 4. Show state; report problems where they start

**If the system knows something, show it. Attach errors to their cause.**

When work is pending or refused, show that and why, rather than leaving the person to guess. Report a problem at the action that caused it, not at a later action that happened to trip over it.

Ask: *When the system is waiting or refusing, where can the person see that, and why?*

> "Transparency is generally good."
>
> "The error I want to have is when you create the workstuff folder, not when you move the note."

### 5. Size the design to real data and the real setup

**Check what actually exists before designing for an edge case.**

Accept environmental constraints that delete complexity instead of building for setups nobody has.

Ask: *How many real cases are there? Does this solve a problem the owner has?*

> "Does anything like that actually exist in my actual database?"
>
> "I don't need that behavior right now."
>
> "A local copy is a reasonable requirement."

## Working with the owner

These are about running design conversations, not about the product, and apply to any plugin.

- **Ask the owner about what they will see or do; decide mechanics yourself.** Choose the simplest option and say what you chose.
  > "You tell me."
  >
  > "What is the simplest thing that could work for now?"
- **Use the owner's real records as examples when talking to the owner.** Never put them in public documentation, briefs or tests.
  > "Use real examples from my projects. Much easier for me to think about."
- **Surface any new concept entering the model before it ships.** See heuristic 2.
