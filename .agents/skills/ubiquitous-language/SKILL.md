---
name: ubiquitous-language
description: "Build, keep and use a project's ubiquitous language in docs/lexicon.md, agreed with people one term at a time and grouped by bounded context. Use when starting a lexicon, glossary or ubiquitous language; when adding, defining or renaming a domain term; when unsure what to call a domain concept in a plan, doc, code name or UI label; for 'what do we call X'; or to check a codebase's names against the domain language."
---

# Ubiquitous Language

A [ubiquitous language](references/ubiquitous-language.md) is the set of words a team uses for its domain on calls,
in plans and docs, and in code. This skill writes it down as a lexicon: the words grouped by bounded context, each with
a one-sentence definition. You research and propose words. People agree them.

A [bounded context](references/bounded-context.md) is the boundary within which each word has one meaning. Inside a
context, one word means one thing and one thing has one word. Across contexts, the same word can mean different things:
"lead" might be an interested customer in Sales and only a status in Rentals. That is what contexts are for, not a
defect to fix.

## Format

```markdown
One paragraph: what this file is, and how to look a word up or propose one.

# Context name

One paragraph on what this context covers, and what belongs in the context next door.

- **Term**: one-sentence definition; you may also see other-word.
- **Old term** (legacy): one-sentence definition.

## Do not use

- **Word**: why, and what to say instead.

## Open Questions

- What isn't agreed yet, with your recommendation.
```

- Each bounded context is an h1. There is no title heading.
- Terms come first, then Do not use, then Open Questions. Leave out an empty section.
- Define every entity, not every property. A key property, such as a status or type, gets at most one sentence that
  lists its values.
- Put the other words people use into the definition: "you may also see …".
- Mark a word that is no longer used, but still turns up in old records or code, as `(legacy)`.
- A word that means different things in two contexts gets its own entry in each, not an alias.
- Keep the file to words. A [context map](references/context-map.md), where each word lives in the code, and DDD
  reference notes go in other files that the lexicon links to.

## 1. Start

1. Agree the setup with the person: where the file lives (default `docs/lexicon.md`), who else should be credited as
   co-authors, and whether to commit after each agreed term.
2. Propose the bounded contexts before any terms. Search deeply: code modules, database tables, UI navigation and
   labels, help docs, feature files, and the wiki or tickets if you can reach them. Expect four to eight to begin
   with. For each, give a name and one sentence on its scope, and say where the sources disagree. Leave out machinery
   such as edit locks or analytics plumbing: it has no domain language of its own
   ([domain-and-subdomains.md](references/domain-and-subdomains.md)).
3. The person names the contexts. The users' word beats the code's.
4. Write the file with just the context headings and their paragraphs, and show it.

## 2. Grow it, one term at a time

1. Pick the next term in a context. Find out how the code, UI labels, help docs, feature files and wiki use it, and
   what other words people use for it. The rules and steps in feature files are often the closest thing to how people
   talk.
2. Propose a short entry: the term, its definition, other words seen, and any word to avoid. When there is a choice,
   recommend one. Keep proposals short.
3. Refine it with the person until they agree.
4. Update the file, commit if agreed (one commit per term), and show the updated file.
5. Repeat.

The person decides which synonym wins, what a context is called, and what goes under Do not use.

When the person can't answer and a domain expert can, write the question under the context's Open Questions with your
recommendation. Then help the person ask that expert, for example in a short PR comment that lists only what needs
their review.

When a modelling question comes up, such as whether two contexts should be one, answer from the references below and say
which advice you are using.

When the first contexts are done, offer to add a short rule to the project's `AGENTS.md` that points agents at the
lexicon.

## 3. Use it

- Before you name a domain concept in a plan, doc, ticket, code name or UI label, look it up in the lexicon. Use the
  meaning from the context you're working in.
- At a boundary between two contexts, use each side's word and say you are translating. In code, that translation
  belongs in an [anti-corruption layer](references/anti-corruption-layer.md).
- If the word you searched appears after "you may also see", use the entry's term. If it is under Do not use, use what
  the entry says instead.
- If there is no entry, you are either inventing language or you've found a gap. Look for a word the project already
  uses in its UI, docs or code. If you can't find one, reword with words the lexicon has, or propose an entry. Never
  coin a word silently.
- Never put an unagreed word into anything hard to rename: a table or column, an API field, a setting, an analytics
  event or a label customers see. Ask first. If there is nobody to ask, use the closest lexicon word and list the gap
  in your report.
- A change to a word is a change to the model. Say which code names now disagree, but don't rename code in the same
  change unless asked.

When you looked words up during other work, end your report with
`Lexicon gaps: <word> (<context>): <what you did>; …` or `Lexicon gaps: none`.

## 4. Check the code against it

When asked how well the code speaks the language, work one context at a time and list:

- code names that differ from the lexicon's term, such as a class called `Customer` where the context says Guest;
- implementation words in domain code, labels or feature files, such as "record", "row" or "payload";
- another system's words that have leaked past the layer that should translate them;
- generic words, such as "item" or "data", where the context has a term;
- concepts people name in conversation or feature files that have no name in the code, or no lexicon entry.

Report what you find, or record it in a separate document, not the lexicon. Turn missing words into proposed entries
or Open Questions. Don't rename anything unless asked.

## References

Read these when a DDD idea comes up, or to answer a modelling question. Each cites its sources: Evans's
*Domain-Driven Design Reference*, Vernon's *Implementing Domain-Driven Design*, Fowler and others.

- [ubiquitous-language.md](references/ubiquitous-language.md): what a ubiquitous language is, the day-to-day practice,
  and why agents need to be pointed at it.
- [bounded-context.md](references/bounded-context.md): why one word can mean two things, and how contexts differ from
  subdomains. Read it before proposing contexts.
- [domain-and-subdomains.md](references/domain-and-subdomains.md): core, supporting and generic subdomains, and code
  that is machinery rather than domain.
- [context-map.md](references/context-map.md): how contexts relate (upstream and downstream, shared kernel,
  conformist, big ball of mud and the rest). Read it before drawing a map.
- [anti-corruption-layer.md](references/anti-corruption-layer.md): translating at a boundary, and renaming as legacy
  code is ported.
