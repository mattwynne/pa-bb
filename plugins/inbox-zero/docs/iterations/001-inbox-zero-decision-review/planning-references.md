# Iteration 001 planning references

Use [the specification](spec.md) for behaviour and scope. Open the [historical dashboard prototype](historical-dashboard-prototype.html) in a browser to explore the older mailbox counts. Its filters, date inspection and chart gaps are useful design references. The Flow example uses illustrative numbers. The agreed chart samples five folder populations directly. The prototype's time panel belongs to an earlier idea and time tracking is deferred.

## Historical data

The [original chart](https://mattwynne.github.io/email-tools/) reads a [newline-delimited export](https://github.com/mattwynne/email-tools/blob/fe1f1ab5dec8e9303214d1d7cc797b799390851f/data/stats.ndjson). At that revision, 1,055 of 1,195 samples contain exactly Inbox, Screener, Paperwork and Feed with totals matching the sum of their counts. The prototype uses the last comparable observation on each of 1,024 Vancouver dates. For import, retain original timestamps and distinguish a missing folder or missed sample from a measured zero. The [collector](https://github.com/mattwynne/email-tools/blob/fe1f1ab5dec8e9303214d1d7cc797b799390851f/src/count.ts) sums folder memberships. Preserve that definition for historical comparisons.

## Archive-history investigation

The current Fastmail MCP tools expose receipt time and present folder membership. The supported JMAP mail reads and MsgVault label records do not expose when a particular message entered Archive. Fastmail-specific JMAP extension support is unknown. The investigation used the existing authorized interfaces and required no additional access.

The pinned NDJSON export contains no Archive counts. Preserve those historical gaps. Use scheduled read-only observations for Archive stock. A difference between consecutive observations is net change, including any mail removed in the interval. Received dates describe the age of mail in Archive. They cannot date the archive moves.

Four dated Inbox Zero decision notes contain independently verified BB-driven archive receipts and can serve as a small validation source for future evidence. They cover only those verified BB moves and cannot reconstruct general history.

## Research and trial questions

The [product precedents in the specification](spec.md#product-precedents-and-design-choices) link to the primary documentation for Inbox Zero, HEY, OmniFocus and Things. During a real session, observe whether scouting finds related evidence before review, whether people can correct a mistaken grouping without losing its sources, and whether switching between oldest-first and newest-first helps them begin. The effects of an unsubscribe on other issues of the same list and the useful scouting depth remain open.

For test design, use the [writing-tests guidance](https://github.com/mattwynne/skills/blob/739e21e97c9698c06a74bdc89d166e80c1a798e4/skills/writing-tests/SKILL.md) alongside the specification's business examples. Exercise settlement and archive eligibility through the application boundary. Use dashboard tests for presentation and focused adapter checks for provider-specific behaviour.
