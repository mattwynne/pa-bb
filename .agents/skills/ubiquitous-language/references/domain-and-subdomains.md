# Domain and Subdomains: Core, Supporting, Generic

What a domain, a model and a subdomain are; the three kinds of subdomain and how much effort each deserves; and
cohesive mechanisms, which are not subdomains at all. The boundary a model and its language hold within →
[bounded-context.md](bounded-context.md).

## Definitions

> **domain**: A sphere of knowledge, influence, or activity. The subject area to which the user applies a program is
> the domain of the software.
>
> **model**: A system of abstractions that describes selected aspects of a domain and can be used to solve problems
> related to that domain.
>
> — Eric Evans, *Domain-Driven Design Reference*, Definitions

A **subdomain** is one part of the domain, such as taking bookings or keeping the customer ledger. Subdomains describe
the business, the problem space, whether or not any software exists. The software's answer to a subdomain is a model
inside a [bounded context](bounded-context.md), in the solution space (Vernon, chapter 2).

## Three kinds of subdomain

Not every part deserves the same care. DDD sorts subdomains by how much they set the business apart.

| Kind | What it is | How much to invest | Its language |
| --- | --- | --- | --- |
| **Core** | The reason the software exists: what customers choose it for. | The most: the best people, the deepest model, built in house. | The business's own, and the most carefully kept. |
| **Supporting** | Specific to this business and needed, but not what sets it apart. | Enough: build it, keep the model simple. | The business's own, simpler. |
| **Generic** | A problem every business has, already solved elsewhere. | The least: buy, adopt or reuse where you can. | Borrowed from the vendor or the industry. |

Microsoft's architecture guide states the three in one line each:

- "Core subdomains provide a competitive advantage."
- "Supporting subdomains keep the business operational but don't differentiate it from competitors."
- "Generic subdomains represent problems that the industry already solved."

Vernon defines the same three in chapter 2: a supporting subdomain models something essential to the business that is
not core, and a generic subdomain captures nothing special to the business but is still needed for the whole solution.
In his case study, identity and access is the generic one. Vlad Khononov adds the practical difference: generic
subdomains are hard but solved problems, while supporting subdomains are usually simple and have no ready-made
solution, so you build them.

### Core domain

> Boil the model down. Define a core domain and provide a means of easily distinguishing it from the mass of supporting
> model and code. Bring the most valuable and specialized concepts into sharp relief. Make the core small.
>
> Apply top talent to the core domain, and recruit accordingly. Spend the effort in the core to find a deep model and
> develop a supple design—sufficient to fulfill the vision of the system.
>
> Justify investment in any other part by how it supports the distilled core.
>
> — Evans, Core Domain

### Generic subdomains

> Identify cohesive subdomains that are not the motivation for your project. Factor out generic models of these
> subdomains and place them in separate modules. Leave no trace of your specialties in them.
>
> Once they have been separated, give their continuing development lower priority than the core domain, and avoid
> assigning your core developers to the tasks (because they will gain little domain knowledge from them). Also consider
> off-the-shelf solutions or published models for these generic subdomains.
>
> — Evans, Generic Subdomains

"Leave no trace of your specialties in them" works in both directions. A generic module keeps its own technical or
vendor words, such as lock, prompt or event capture, and those words stay out of the core.

## Cohesive mechanisms: not a subdomain

Some code is not a part of the business at all, just machinery the business needs, such as locking a record while
someone edits it.

> Partition a conceptually cohesive mechanism into a separate lightweight framework. Particularly watch for formalisms
> or well-documented categories of algorithms. Expose the capabilities of the framework with an intention-revealing
> interface. Now the other elements of the domain can focus on expressing the problem ("what"), delegating the
> intricacies of the solution ("how") to the framework.
>
> — Evans, Cohesive Mechanisms

A cohesive mechanism has no domain language of its own. It needs clear technical names, and no lexicon entry.

## Subdomains and the lexicon

- **Each lexicon context usually answers one subdomain.** Classifying each as core, supporting or generic is a team
  decision; propose one and leave it open until the team agrees.
- **The kind decides where the lexicon matters most.** Core and supporting contexts speak the business's own language,
  so a missing word there is a real gap. Generic contexts mostly borrow the vendor's words.
- **Code outside every context**, such as AI plumbing, product analytics or edit locks, is a generic subdomain or a
  cohesive mechanism. It uses technical words, except where it names a domain concept: an analytics event about an
  order still says order.

## Sources

- Eric Evans, [Domain-Driven Design Reference](https://domainlanguage.com/wp-content/uploads/2016/05/DDD_Reference_2015-03.pdf)
  (2015): Definitions; Core Domain; Generic Subdomains; Cohesive Mechanisms. © 2015 Eric Evans, licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Vaughn Vernon, [Implementing Domain-Driven Design](https://www.oreilly.com/library/view/implementing-domain-driven-design/9780133039900/)
  (Addison-Wesley, 2013), chapter 2, "Domains, Subdomains, and Bounded Contexts". Paraphrased, not quoted.
- Vlad Khononov, [What Is Domain-Driven Design?](https://www.oreilly.com/library/view/what-is-domain-driven/9781492057802/ch01.html)
  (O'Reilly, 2019), chapter 1, "Analyzing Business Domains". Paraphrased, not quoted.
- Microsoft, [Use domain analysis to model microservices](https://learn.microsoft.com/en-us/azure/architecture/microservices/model/domain-analysis),
  Azure Architecture Center.
