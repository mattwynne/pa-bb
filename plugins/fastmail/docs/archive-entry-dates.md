# Historical Archive entry dates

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

Fastmail’s public TLS endpoint on port 993 returned a successful pre-login CAPABILITY response without SAVEDATE. Upstream Cyrus marks SAVEDATE as post-authentication. The available BB connections exposed no authenticated IMAP command path. The account’s post-login capability and Archive’s stored dates therefore remain unknown. [Cyrus IMAP capability table](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/imapd.c#L432) · [Fastmail authentication by protocol](https://www.fastmail.com/dev/)

In an existing IMAP session authenticated to the same account, issue a fresh CAPABILITY. If it advertises SAVEDATE, identify the special-use Archive mailbox, open it read-only with EXAMINE and use UID FETCH on a small known UID set for (UID SAVEDATE INTERNALDATE). Include a surviving message independently known to have entered Archive later than receipt. RFC 8514 assigns a new destination save date on COPY or MOVE. FETCH may return NIL on unsupported storage, and date-based SEARCH can fall back to internal date. Upstream Cyrus’s FETCH implementation also substitutes internal date for a missing stored save date. Record ambiguous, missing and validated dates separately before considering any aggregation. [RFC 8514 §§3–4](https://www.rfc-editor.org/rfc/rfc8514.html) · [Cyrus FETCH implementation](https://github.com/cyrusimap/cyrus-imapd/blob/d69c1749ceabfd129e9e571a0288bbb62ef53886/imap/index.c#L3976-L3988)

Only validated entry dates for surviving memberships can contribute to a historical lower bound. Messages that later left Archive can be absent from that population. Historical stock measurements take precedence, and an unknown sample has no measured zero. See the [chart investigation](../../inbox-zero/docs/iterations/001-inbox-zero-decision-review/planning-references.md#archive-history-investigation) for the independent export and receipt checks.
