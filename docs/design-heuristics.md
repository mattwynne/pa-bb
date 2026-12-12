# Product design heuristics

These heuristics guide product decisions in PA for BB and in other software the owner builds. They were distilled from an example-mapping session about edits made in Obsidian flowing back into the GTD plugin, which serves as the worked example throughout. Each heuristic gives a rule, a short explanation, a question to ask when applying it, and the owner's own words.

The root idea: **there is one model, and everything else is a view of it.**

## Product heuristics

### 1. An external surface is a view, not a second source of truth

**The app owns the model; edits in a view are requests against it, and the result is projected back.**

Obsidian, or any other surface a person can edit, shows the model and can ask it to change. The app decides what the edit means, applies it and writes the correct result back into the view. Anything in the view that does not fit the model is repaired and flagged. It is never used to widen the model.

Ask: *What does this mean in the model? If nothing, repair it and say so.*

> "It should just project it into the correct place in Obsidian according to its model."

### 2. One intent, one command

**Every way of doing something goes through the same application command, with the same side effects.**

Moving a note to the Done folder runs the same Done command as the panel button. Creating a new project note runs New Project, whose sync finds the note already exists and fills it in. Never build a surface-specific second version of an operation; copies drift (see [ADR 0014](adrs/0014-one-operation-every-front-door.md)).

Ask: *Which command already does this?*

> "The movement in Obsidian should be a signal to run the same done command through the application."

### 3. Concepts come from the domain, not from storage or code

**The model holds things the domain literature or the owner would name.**

For GTD, that means the concepts GTD describes. Folder layout organises notes; it does not imply concepts such as nested Areas or extra statuses. A new concept needs the owner's explicit say-so.

Ask: *Can you point to it in the domain, or was it inferred from where files sit?*

> "This seems like something that's got into the code without me knowing about it."
>
> "It implies another status."

### 4. Do the obvious thing; don't second-guess the user

**State the behaviour without "unless". If an "unless" guards a recoverable mistake, drop it.**

Safeguards that guessed at sync artefacts were all removed from the GTD design: treating an old value that reappears as stale, holding back a note that returns to Done after being reopened, sparing a busy thread, a second check before treating a note as missing, and a special case for untitled notes. Each added a rule the person could not predict, to prevent a mistake they could easily undo.

Ask: *Can you state the behaviour without "unless"?*

> "Keep it simple, run the same done command."
>
> "We don't want to have a special case for that."

### 5. Identity makes simplicity safe

**Heuristic 4 works only because nothing is lost.**

Assign a permanent ID as early as possible. Treat "deleted" as a recoverable state. When an item returns, restore the same object with its history, never a duplicate.

Ask: *If the obvious behaviour is wrong, does the same object come back intact?*

> "We should add the project ID as rapidly as possible."
>
> "Restore the original project."

### 6. Show state; report problems where they start

**If the system knows something, show it. Attach errors to their cause.**

Show a Busy state while a new item settles rather than leaving the person to guess. Flag an unexpected folder when it is created, not the note later moved into it.

Ask: *When the system is waiting or refusing, where can the person see that, and why?*

> "Transparency is generally good."
>
> "The error I want to have is when you create the [unexpected] folder, not when you move the note."

### 7. Keep the whole record in one canonical place and link to it

**Keep everything; give each fact one home that others link to.**

A full correspondence archive lives in its own note, linked from the working note. People are always linked to their person record rather than copied into each note. Limits belong on views, never on the record, and an implementation limit must not silently become a product rule.

Ask: *Is this a copy or a link? If something is truncated, was that a product choice?*

> "Why is there a limit?"
>
> "Always use a link to a person record."

### 8. Size the design to real data and the real setup

**Check what actually exists before designing for an edge case.**

Accept environmental constraints that delete complexity, such as requiring a local copy of the vault, or writing one way where nobody edits the other side.

Ask: *How many real cases are there? Does this solve a problem the owner has?*

> "Does anything like that actually exist in my actual database?"
>
> "I don't need that behavior right now."
>
> "A local copy is a reasonable requirement."

## Design-conversation heuristics

- **Ask the owner about what they will see or do; decide mechanics yourself.** Choose the simplest option and say what you chose.
  > "You tell me."
  >
  > "What is the simplest thing that could work for now?"
- **Use the owner's real records as examples when talking to the owner.** Never put them in public documentation, briefs or tests.
  > "Use real examples from my projects. Much easier for me to think about."
- **Surface any new concept entering the model before it ships.** See heuristic 3.

## How the heuristics relate

Heuristics 1 and 3 overlap: both make the model authoritative. Heuristic 1 governs sync behaviour; heuristic 3 governs what the model may contain. Heuristics 4 and 5 are a pair: simple behaviour is acceptable because identity makes every mistake recoverable.
