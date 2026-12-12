# Bounded Context

What a bounded context is, why one word can mean different things in two of them, and how bounded contexts relate to
subdomains. How contexts meet → [context-map.md](context-map.md).

## Definition

Evans defines two words:

> **context**: The setting in which a word or statement appears that determines its meaning. Statements about a model
> can only be understood in a context.
>
> **bounded context**: A description of a boundary (typically a subsystem, or the work of a particular team) within
> which a particular model is defined and applicable.
>
> — Eric Evans, *Domain-Driven Design Reference*, Definitions

Fowler: "Bounded Context is a central pattern in Domain-Driven Design." DDD "deals with large models by dividing them
into different Bounded Contexts and being explicit about their interrelationships."

## Why one word can mean two things

A large business does not speak one language. Fowler's examples are "Customer" and "Product", which mean subtly
different things to different parts of the same company. Trying to give every word one meaning across the whole
business either produces a model nobody recognises or quietly breaks the code that relied on the other meaning.

Fowler: "since models act as Ubiquitous Language, you need a different model when the language changes." So a bounded
context is drawn where the language changes, and inside it each word has one meaning.

For example, in a venue-booking business:

- **Lead** might be someone interested in an event in Registration, but only a booking status in Rentals.
- **Inquiry** might be a possible hirer's request in Rentals, and a customer's message to a venue in a Marketplace.
- **Client** might mean the hirer in Rentals, so the context that bills the venue says customer instead.

Each of those gets its own entry in its own context. None of them is a defect to fix.

## The pattern

> Explicitly define the context within which a model applies. Explicitly set boundaries in terms of team
> organization, usage within specific parts of the application, and physical manifestations such as code bases and
> database schemas. Apply Continuous Integration to keep model concepts and terms strictly consistent within these
> bounds, but don't be distracted or confused by issues outside.
>
> — Evans, Bounded Context

## Bounded contexts and subdomains

The two are easy to mix up:

- A **subdomain** is a part of the business: what the business does, whether or not any software exists. It belongs
  to the problem. → [domain-and-subdomains.md](domain-and-subdomains.md)
- A **bounded context** is the boundary of one model and its language. It belongs to the solution: the words the team
  agreed on and the code that uses them.

Vaughn Vernon draws the line this way: subdomains sit in the problem space and bounded contexts in the solution space,
and the goal is one bounded context per subdomain. He also notes that a bounded context often marks off a whole
system, application or business service, not just a domain model. Microsoft's architecture guide says the same: "Each
bounded context contains a domain model that represents a specific subdomain of the larger application." In practice
the two drift apart, especially in older systems, and noticing where is useful.

## Drawing them in practice

- **A lexicon draws them by language.** One section per context, each opening with a paragraph that says what the
  context covers and what belongs next door. Draw a line where the words change meaning.
- **The code may not have drawn them yet.** An older system often has one model over one database, with single classes
  holding words from several contexts. In DDD terms that is a [big ball of mud](context-map.md#big-ball-of-mud): a
  statement about missing boundaries, not about quality. Record where the code and the contexts disagree in a separate
  document, not in the lexicon.
- **Name the context before you name the thing.** A word means what its context says. At a boundary, translate
  explicitly, and say so, rather than letting one context's word leak into the other.

## Sources

- Eric Evans, [Domain-Driven Design Reference](https://domainlanguage.com/wp-content/uploads/2016/05/DDD_Reference_2015-03.pdf)
  (2015): Definitions; Bounded Context. © 2015 Eric Evans, licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Vaughn Vernon, [Implementing Domain-Driven Design](https://www.oreilly.com/library/view/implementing-domain-driven-design/9780133039900/)
  (Addison-Wesley, 2013), chapter 2, "Domains, Subdomains, and Bounded Contexts". Paraphrased, not quoted.
- Martin Fowler, [Bounded Context](https://martinfowler.com/bliki/BoundedContext.html) (2014).
- Microsoft, [Use domain analysis to model microservices](https://learn.microsoft.com/en-us/azure/architecture/microservices/model/domain-analysis),
  Azure Architecture Center.
