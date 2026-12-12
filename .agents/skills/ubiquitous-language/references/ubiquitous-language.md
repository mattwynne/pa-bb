# Ubiquitous Language

What Domain-Driven Design (DDD) means by a ubiquitous language, how a team keeps one, and what to do when a word is
missing or wrong. The boundary a language holds within → [bounded-context.md](bounded-context.md).

## Definition

> A language structured around the domain model and used by all team members within a bounded context to connect all
> the activities of the team with the software.
>
> — Eric Evans, *Domain-Driven Design Reference*, Definitions

Martin Fowler calls it "the practice of building up a common, rigorous language between developers and users", and
adds that the language "should evolve as the team's understanding of the domain grows".

## Why it matters

When the words people use on a call differ from the words in the code, every conversation needs a translation, and
something is lost each time. Evans: "Translation blunts communication and makes knowledge crunching anemic."

Each side has its own dialect. Users and support staff use the product's words, developers use the code's words, and
neither alone can serve as the common language. The ubiquitous language is the one both sides agree to use instead.

## The practice

Evans's pattern, in full:

> Use the model as the backbone of a language. Commit the team to exercising that language relentlessly in all
> communication within the team and in the code. Within a bounded context, use the same language in diagrams,
> writing, and especially speech.
>
> Recognize that a change in the language is a change to the model.
>
> Iron out difficulties by experimenting with alternative expressions, which reflect alternative models. Then refactor
> the code, renaming classes, methods, and modules to conform to the new model. Resolve confusion over terms in
> conversation, in just the way we come to agree on the meaning of ordinary words.

And the division of labour: "Domain experts should object to terms or structures that are awkward or inadequate to
convey domain understanding; developers should watch for ambiguity or inconsistency that will trip up design."

What that means day to day:

- **One language per bounded context.** A word can mean different things in two contexts, but inside one context it
  means one thing. Say which context you are in before you argue about a word.
- **Use it everywhere.** Calls, tickets, plans, docs, UI text, and the names of classes, methods, fields, tables and
  API keys.
- **A missing word is a signal.** If the concept you need has no word yet, either you are inventing language the
  business does not use, so reword with the words it does use, or the model is missing a concept. Find out which, and
  agree the word with the people who will say it.
- **An awkward word is a signal too.** Two words for one thing, or one word for two things, usually hides a modelling
  mistake.
- **A new word changes the model.** Rename the code as you touch it, rather than keeping a translation forever.

## Keeping it written down

- **A lexicon file** holds the language: one section per bounded context, one sentence per term, a **Do not use** list
  with the reason for each word, and **Open Questions** for words not yet agreed.
- **An agent rule** in `AGENTS.md` makes every agent use the lexicon's words in plans, docs and code, and look a word
  up before naming anything.
- **Legacy names stay until the code is ported.** A separate document records each old code name next to its lexicon
  word, and new or ported code uses the lexicon word.

## Agents and the language

A language model knows the common words for a business, not this team's. Asked to name something, it reaches for the
usual word, such as booking, customer or merchant, and those are often exactly the words a team's **Do not use** lists
ban. Fowler makes the same point about generating glossaries with an LLM: a team's private vocabulary isn't in its
training data. So an agent has to be told where the language lives, check it before naming anything, and say when a
word is missing rather than coin one.

## Sources

- Eric Evans, [Domain-Driven Design Reference](https://domainlanguage.com/wp-content/uploads/2016/05/DDD_Reference_2015-03.pdf)
  (2015): Definitions; Ubiquitous Language. © 2015 Eric Evans, licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Martin Fowler, [Ubiquitous Language](https://martinfowler.com/bliki/UbiquitousLanguage.html) (2006).
- Martin Fowler, [Generated Glossary](https://martinfowler.com/bliki/GeneratedGlossary.html).
