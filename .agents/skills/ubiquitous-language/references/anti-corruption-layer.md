# Anti-Corruption Layer

What an anti-corruption layer is, when to build one, its costs, and how it relates to replacing legacy code. The other
ways two contexts can relate → [context-map.md](context-map.md).

## Definition

> As a downstream client, create an isolating layer to provide your system with functionality of the upstream system
> in terms of your own domain model. This layer talks to the other system through its existing interface, requiring
> little or no modification to the other system. Internally, the layer translates in one or both directions as
> necessary between the two models.
>
> — Eric Evans, *Domain-Driven Design Reference*, Anticorruption Layer

Microsoft's one-line version: "Implement a facade or adapter layer between different subsystems that don't share the
same semantics."

## The problem it solves

When your code talks to a system with a different model, the easy path is to use that system's words and shapes
directly. Each call is small, but together they bend your model toward theirs. Evans: "A large interface with an
upstream system can eventually overwhelm the intent of the downstream model altogether, causing it to be modified to
resemble the other system's model in an ad hoc fashion."

The layer keeps the other system's words on its side of the line. If your lexicon says lodging type and a channel
manager says room type, your code says lodging type, and only the layer says room type.

## When to build one

- **Build one** when the other system's model is different from yours, you can't change it, and you don't want its
  words spreading through your code. Outside services and legacy code are the usual cases.
- **Conform instead** when translating costs more than it saves and the other model is good enough. That is the
  [conformist](context-map.md#conformist) choice, and it means adopting the other side's language.

The costs are real. From Microsoft's list: the layer "adds latency to calls between the two systems", "adds an extra
service that you must manage and maintain", and you must "maintain and monitor transaction and data consistency"
across it. Decide too whether the layer is permanent or goes away once a migration finishes.

## Replacing legacy code: the strangler fig

Fowler's strangler fig is "a gradual approach to legacy modernization": new code is "built on top of, yet separate to
the legacy code base", and "we move bits of behavior from the legacy system into the new code base". The new code
needs an anti-corruption layer facing the old code, or the old model's words move across with the behaviour.

The seam where new code reads the legacy model is the place a ported feature takes the lexicon's word while the legacy
class and table keep the old one. Rename as you port. Code that runs old and new implementations side by side to
compare them is transitional, and goes away when the migration ends.

## Where to look for them

| Layer | What it translates |
| --- | --- |
| Integration with an outside service | The service's API and words into your own, such as a channel manager's room types and rate plans into your lodging types and prices. |
| Payment providers | Each provider's API into your payments and transactions, such as a provider's dispute into your chargeback. |
| A third-party plugin or library's data | Its records into your own types. |
| Legacy to new code | Legacy names into the lexicon's words as each module is ported. |

A layer can work and still use the wrong word. If its own code adopts a word the lexicon avoids, say so in your report.

## Sources

- Eric Evans, [Domain-Driven Design Reference](https://domainlanguage.com/wp-content/uploads/2016/05/DDD_Reference_2015-03.pdf)
  (2015): Anticorruption Layer. © 2015 Eric Evans, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Vaughn Vernon, [Implementing Domain-Driven Design](https://www.oreilly.com/library/view/implementing-domain-driven-design/9780133039900/)
  (Addison-Wesley, 2013), chapter 3, "Context Maps", which works through anti-corruption layers in its case study.
  Paraphrased, not quoted.
- Microsoft, [Anti-corruption Layer pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/anti-corruption-layer),
  Azure Architecture Center.
- Martin Fowler, [Strangler Fig](https://martinfowler.com/bliki/StranglerFigApplication.html) (2024).
