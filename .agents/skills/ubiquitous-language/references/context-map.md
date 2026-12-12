# Context Map and Context Relationships

What a context map is, and the words DDD uses for how two bounded contexts relate, each with a typical example. The
translation layer in depth → [anti-corruption-layer.md](anti-corruption-layer.md). What a context is →
[bounded-context.md](bounded-context.md).

## Context map

> Identify each model in play on the project and define its bounded context. This includes the implicit models of
> non-object-oriented subsystems. Name each bounded context, and make the names part of the ubiquitous language.
>
> Describe the points of contact between the models, outlining explicit translation for any communication,
> highlighting any sharing, isolation mechanisms, and levels of influence.
>
> Map the existing terrain. Take up transformations later.
>
> — Eric Evans, *Domain-Driven Design Reference*, Context Map

The last line matters most: a context map describes what is there today, not what we would like. Vernon gives the
same advice in chapter 3: draw the map of the current situation first.

Keep the map out of the lexicon. Put it in its own document and link to it from the lexicon's opening paragraph.

## Upstream and downstream

> A relationship between two groups in which the "upstream" group's actions affect project success of the
> "downstream" group, but the actions of the downstream do not significantly affect projects upstream.
>
> — Evans, Definitions

The supplier of a model is upstream; whoever consumes it is downstream. A payment provider is upstream of your
payments code: it changes its API and you adapt, never the other way round. On a drawn map, point the arrow from the
downstream context to the upstream one it depends on.

## Relationships

Most of these patterns describe how two **teams** cooperate. When one team owns every context in a codebase, the team
patterns matter less than the ones about **translation**, which apply whenever two models meet.

### Partnership

Two contexts that succeed or fail together plan and integrate together. Evans: "forge a partnership between the teams
in charge of the two contexts".

### Shared kernel

> Designate with an explicit boundary some subset of the domain model that the teams agree to share. Keep this kernel
> small.

For example, money and date types shared by nearly every context are a small, deliberate kernel. One entity class
that several contexts all pile their fields onto is not: it is shared by accident, which is a big ball of mud (below).

### Customer/supplier

The downstream team's needs go into the upstream team's planning, often enforced by tests the two write together.
Evans: "Establish a clear customer/supplier relationship between the two teams".

### Conformist

> Eliminate the complexity of translation between bounded contexts by slavishly adhering to the model of the upstream
> team.

Choose this when translating costs more than it saves. You then share the upstream's language too. For example, a
context that uses a platform's users, sites and roles exactly as the platform defines them, and so lists the
platform's words as other names for its own terms.

### Anticorruption layer

> As a downstream client, create an isolating layer to provide your system with functionality of the upstream system
> in terms of your own domain model.

Typical examples: a channel-manager integration, payment-provider adapters, a reader for a third-party plugin's data.
→ [anti-corruption-layer.md](anti-corruption-layer.md)

### Open-host service

> Define a protocol that gives access to your subsystem as a set of services. Open the protocol so that all who need to
> integrate with you can use it.

For example, a public API and its webhooks, used by customers' own integrations.

### Published language

> Use a well-documented shared language that can express the necessary domain information as a common medium of
> communication, translating as necessary into and out of that language.

Usually paired with an open-host service, such as the documented JSON of a public API and its webhook payloads. Those
field names are a public contract, so they should use the lexicon's words, and they are costly to change.

### Separate ways

> Declare a bounded context to have no connection to the others at all, allowing developers to find simple,
> specialized solutions within this small scope.

### Big ball of mud

> Draw a boundary around the entire mess and designate it a big ball of mud. Do not try to apply sophisticated modeling
> within this context. Be alert to the tendency for such systems to sprawl into other contexts.

Evans adds that a big ball of mud "is actually quite practical for some situations". One forms when nothing holds the
boundaries, so models mix, "making definitions and rules ambiguous or contradictory".

A common case is a legacy model where one class and one set of tables serve several contexts at once, so no boundary
exists in that code. Boundaries get drawn as code is ported, and that is also where the code takes the lexicon's words.

## Sources

- Eric Evans, [Domain-Driven Design Reference](https://domainlanguage.com/wp-content/uploads/2016/05/DDD_Reference_2015-03.pdf)
  (2015): Definitions; IV. Context Mapping for Strategic Design. © 2015 Eric Evans, licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Vaughn Vernon, [Implementing Domain-Driven Design](https://www.oreilly.com/library/view/implementing-domain-driven-design/9780133039900/)
  (Addison-Wesley, 2013), chapter 3, "Context Maps". Paraphrased, not quoted.
- DDD Crew, [Context Mapping](https://github.com/ddd-crew/context-mapping): a one-page cheat sheet of these patterns.
- Brian Foote and Joseph Yoder, [Big Ball of Mud](http://www.laputan.org/mud/mud.html) (1997).
