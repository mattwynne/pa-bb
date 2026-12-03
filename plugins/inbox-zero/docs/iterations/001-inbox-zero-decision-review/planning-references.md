# Iteration 001 planning references

Use [the specification](spec.md) for behaviour and scope. Open the [historical dashboard prototype](historical-dashboard-prototype.html) in a browser to explore the older mailbox counts. Its filters, date inspection and chart gaps are useful design references. The Flow example uses illustrative numbers. The agreed chart samples five folder populations directly. The prototype's time panel belongs to an earlier idea and time tracking is deferred.

## Historical data

The [original chart](https://mattwynne.github.io/email-tools/) reads a [newline-delimited export](https://github.com/mattwynne/email-tools/blob/fe1f1ab5dec8e9303214d1d7cc797b799390851f/data/stats.ndjson). At that revision, 1,055 of 1,195 samples contain exactly Inbox, Screener, Paperwork and Feed with totals matching the sum of their counts. The prototype uses the last comparable observation on each of 1,024 Vancouver dates. For import, retain original timestamps and distinguish a missing folder or missed sample from a measured zero. The [collector](https://github.com/mattwynne/email-tools/blob/fe1f1ab5dec8e9303214d1d7cc797b799390851f/src/count.ts) sums folder memberships. Preserve that definition for historical comparisons.

## Optional Archive-history investigation

Cyrus advertises [IMAP SAVEDATE after authentication](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/imapd.c#L432) and implements [per-mailbox addedDates in JMAP](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/jmap_mail.c#L9057-L9085). The implementation can [fall back to the message's internal date](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/msgrecord.c#L260-L270). Support and timestamp quality for the intended account are unverified. A small read-only pilot could compare timestamps against independently known archive moves on older messages. Even accurate entry dates for surviving messages omit subsequent departures. Live five-folder sampling can proceed independently.

## Research and trial questions

The [product precedents in the specification](spec.md#product-precedents-and-design-choices) link to the primary documentation for Inbox Zero, HEY, OmniFocus and Things. During a real session, observe whether scouting finds related evidence before review, whether people can correct a mistaken grouping without losing its sources, and whether switching between oldest-first and newest-first helps them begin. The effects of an unsubscribe on other issues of the same list and the useful scouting depth remain open.

For test design, use the [writing-tests guidance](https://github.com/mattwynne/skills/blob/739e21e97c9698c06a74bdc89d166e80c1a798e4/skills/writing-tests/SKILL.md) alongside the specification's business examples. Exercise settlement and archive eligibility through the application boundary. Use dashboard tests for presentation and focused adapter checks for provider-specific behaviour.
