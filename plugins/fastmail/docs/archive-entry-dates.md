# Archive entry dates

## Mail flow

Inbox Zero can use IMAP SAVEDATE for new system Archive entries when the owner enables the [optional Archive timing setup](setup.md#optional-archive-timing-for-inbox-zero). JMAP receipt time and the verified Archive membership delta still determine which entries can contribute a cycle time. Cycle time selects verified pairs by save time. Throughput and cycle pairs timed by polls keep their existing window attribution.

The read verifies the login against the authenticated primary personal JMAP account. After TLS login, it requires SAVEDATE, OBJECTID and SPECIAL-USE, uses EXAMINE on the unique special-use Archive, and requires its MAILBOXID to match the JMAP system Archive. It searches the exact JMAP Email IDs as IMAP EMAILIDs and checks UID and EMAILID on the metadata fetch. The lookup is bounded and checks that the JMAP Archive query state still matches the observed one after any usable IMAP result. [RFC 8474](https://www.rfc-editor.org/rfc/rfc8474) · [RFC 8514](https://www.rfc-editor.org/rfc/rfc8514)

For copies of a message, BB uses the earliest surviving save when every retrieved copy has a usable date. It requires SAVEDATE to be strictly after INTERNALDATE and JMAP receipt, and requires the save second to fit between the membership checks. A stale earliest copy, missing or equal date, changed query state or unverified identity leaves the poll bounds in place. Imports can preserve older receipt and internal dates. Only current surviving copies are visible to this check.

## Historical cycle reconstruction

An explicit Inbox Zero backfill uses the same login, system Archive identity and read-only TLS path. It matches the JMAP login case-sensitively, searches undeleted Archive UIDs using IMAP save-date calendar filters, then checks the requested half-open range against the returned instants. It looks up all undeleted copies by exact EMAILID, including older copies that may place the earliest surviving entry before the range. It verifies current JMAP Archive membership and agreement between JMAP receipt and the chosen copy's INTERNALDATE to the second. Missing, equal or inconsistent dates and departed memberships cannot contribute pairs. A changed Archive query state or a read that exceeds the metadata cap prevents a partial save.

Only the save instant and aggregated cycle duration and count are retained. Existing historical folder exports contain counts. [Inbox Zero backfill command](../../inbox-zero/README.md#backfill-archive-cycle-time)

## Historical investigation

On December 3, 2026, a read-only check on one authenticated Fastmail personal account reproduced an earlier rejection of `addedDates`. Fastmail accepted the account, message IDs and standard properties. It rejected the capability needed for that additional property.

## JMAP comparison

The earlier probe selected the session’s primary Mail account, verified its identity and resolved Archive by mailbox role. It called `Email/query` with `filter: {inMailbox: archiveId}`, `collapseThreads: false`, `calculateTotal: true` and `limit: 5`. It added the Cyrus URI to the request only if the session advertised it. The resulting POST to the session’s API URL used this JSON shape, with identifiers replaced.

```json
{
  "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  "methodCalls": [["Email/get", {
    "accountId": "A1",
    "ids": ["M1", "M2", "M3", "M4", "M5"],
    "properties": ["id", "mailboxIds", "addedDates", "receivedAt"]
  }, "call"]]
}
```

The follow-up took one fresh five-message Archive sample and held the account, IDs and call ID fixed across four requests. The session advertised Core and Mail, and the account advertised Mail. Both the session’s `capabilities` map and the selected account’s `accountCapabilities` map lacked `https://cyrusimap.org/ns/jmap/mail`.

| Request capabilities | Email properties | Fastmail response |
| --- | --- | --- |
| Core, Mail | id, mailboxIds, receivedAt | Five distinct IDs matched, each in Archive, empty notFound |
| Core, Mail | Same, plus addedDates | Method error, invalidArguments |
| Core, Mail, Cyrus Mail | Same, plus addedDates | HTTP 400, urn:ietf:params:jmap:error:unknownCapability |
| Core, Mail, Cyrus Mail | id, mailboxIds, receivedAt | HTTP 400, same problem type |

Cyrus registers the case-sensitive Email property under that exact extension URI. On supporting servers the client checks session and account support, then includes the URI in the top-level `using` array. A successful `Email/get` returns a map keyed by mailbox ID on each Email. The last two rows deliberately requested the unadvertised capability to distinguish request rejection from method argument validation. The first error alone could not establish the cause. [Cyrus property registry](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/jmap_props/email.gperf#L58-L59) · [Cyrus capability identifier](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/jmap_api.h) · [JMAP Core §§2, 3.1, 3.6](https://www.rfc-editor.org/rfc/rfc8620.html)

Standard JMAP gives current membership and receipt time. Changes methods operate from a previously retained state and can return `cannotCalculateChanges`. They do not supply a retrospective timestamp for each Archive entry. Cyrus also gates `removedDates` behind the same extension. For `addedDates`, Cyrus reads a mailbox record’s save date, falls back to internal date when that field is zero, and keeps the earliest added time among extant copies in that mailbox. A date matching receipt alone is ambiguous. [JMAP Mail §§4, 4.3](https://www.rfc-editor.org/rfc/rfc8621.html) · [Cyrus membership dates](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/jmap_mail.c#L818-L850) · [Cyrus saved-date accessor](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/msgrecord.c)

## Independent IMAP check

Fastmail’s public TLS endpoint on port 993 returned a pre-login CAPABILITY response without SAVEDATE. Upstream Cyrus marks SAVEDATE as post-authentication. A separate historical read using an authenticated session verified SAVEDATE and the special-use Archive for that account. The credential used for that investigation is no longer available to BB. [Cyrus IMAP capability table](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/imapd.c#L432) · [Fastmail authentication by protocol](https://www.fastmail.com/dev/)

In an existing IMAP session authenticated to the same account, issue a fresh CAPABILITY. If it advertises SAVEDATE, identify the special-use Archive mailbox, open it read-only with EXAMINE and use UID FETCH on a small known UID set for (UID SAVEDATE INTERNALDATE). Include a surviving message independently known to have entered Archive later than receipt. RFC 8514 assigns a new destination save date on COPY or MOVE. FETCH may return NIL on unsupported storage, and date-based SEARCH can fall back to internal date. Upstream Cyrus’s FETCH implementation also substitutes internal date for a missing stored save date. Record ambiguous, missing and validated dates separately before considering any aggregation. [RFC 8514 §§3–4](https://www.rfc-editor.org/rfc/rfc8514.html) · [Cyrus FETCH implementation](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/index.c#L3976-L3988)

Only validated entry dates for surviving memberships can contribute to a historical lower bound. Messages that later left Archive can be absent from that population. Historical stock measurements take precedence, and an unknown sample has no measured zero. See the [chart investigation](../../inbox-zero/docs/iterations/001-inbox-zero-decision-review/planning-references.md#archive-history-investigation) for the independent export and receipt checks.
