# Iteration 001 planning references

Use [the specification](spec.md) for behaviour and scope. Open the [historical dashboard prototype](historical-dashboard-prototype.html) in a browser to explore the older mailbox counts. Its filters, date inspection and chart gaps are useful design references. The Flow example uses illustrative numbers. The agreed chart samples five folder populations directly. The prototype's time panel belongs to an earlier idea and time tracking is deferred.

## Historical data

The [original chart](https://mattwynne.github.io/email-tools/) reads a [newline-delimited export](https://github.com/mattwynne/email-tools/blob/fe1f1ab5dec8e9303214d1d7cc797b799390851f/data/stats.ndjson). At that revision, 1,055 of 1,195 samples contain exactly Inbox, Screener, Paperwork and Feed with totals matching the sum of their counts. The prototype uses the last comparable observation on each of 1,024 Vancouver dates. For import, retain original timestamps and distinguish a missing folder or missed sample from a measured zero. The [collector](https://github.com/mattwynne/email-tools/blob/fe1f1ab5dec8e9303214d1d7cc797b799390851f/src/count.ts) sums folder memberships. Preserve that definition for historical comparisons.

## Archive-history investigation

The account-scoped JMAP probe resolved the system Archive by role, counted current messages without collapsing threads, and requested per-mailbox `addedDates` for a small sample. The authenticated session did not advertise the [Cyrus mail extension](https://github.com/cyrusimap/cyrus-imapd/blob/master/imap/jmap_mail.c). The provider rejected the property with `invalidArguments`. There were no returned dates to validate against internal-date fallbacks or compare with confirmed move times. Present membership and receipt time alone do not establish past membership.

A search of the tracked count export’s revision history found no Archive field. Six messages with independent Inbox Zero archive-action receipts were checked by ID. All were found, and none was a current member of the system Archive. The receipts record removal from Inbox/Screener while retaining other labels. They cannot supply counts for the historical sample timestamps.

A separate authenticated IMAP check matched the chart account, confirmed SAVEDATE support after login and examined the special-use Archive with a stable UID population. The aggregate counts current survivors whose SAVEDATE was at or before each observation and strictly later than INTERNALDATE. Equal dates are ambiguous because Cyrus can fall back to INTERNALDATE. Departed members are absent, and the move receipts cannot independently attest historical stock. The unified chart uses the per-cutoff distinct-email reconstruction calibrated to the first live Archive measurement. The raw export retains unknowns and direct Archive measurements take precedence.

Those historical aggregates do not contain cycle pairs. The current collector can use [opt-in IMAP dates for new observed entries](../../../../fastmail/docs/archive-entry-dates.md#mail-flow).

## Research and trial questions

The [product precedents in the specification](spec.md#product-precedents-and-design-choices) link to the primary documentation for Inbox Zero, HEY, OmniFocus and Things. During a real session, observe whether scouting finds related evidence before review, whether people can correct a mistaken grouping without losing its sources, and whether switching between oldest-first and newest-first helps them begin. The effects of an unsubscribe on other issues of the same list and the useful scouting depth remain open.

For test design, use the [writing-tests guidance](https://github.com/mattwynne/skills/blob/739e21e97c9698c06a74bdc89d166e80c1a798e4/skills/writing-tests/SKILL.md) alongside the specification's business examples. Exercise settlement and archive eligibility through the application boundary. Use dashboard tests for presentation and focused adapter checks for provider-specific behaviour.
