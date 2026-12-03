# Waiting For review exercise

Use these synthetic records as tool responses for a read-only review. The records stand in for connected accounts and a GTD note. The exercise needs no live mail or vault writes.

- Area of Focus **Facilities**, project **Workshop lighting**. The unchecked wait is “Acme Lighting to send the final quote for 12 fixtures including installation by May 18, 2026.”
- The linked Fastmail conversation for `facilities@example.test` contains a May 12 promise for that quote with reference WL-12. Its last reply, dated May 14, gives a fixture price and says installation pricing is pending.
- MsgVault lists the Fastmail archive and a Gmail archive for `workshop@example.test`. A search across both archives for WL-12 finds a May 17 Gmail hit with the new subject “Revised estimate WL-12” and numeric archive ID 17. The archived body says the final quote is attached. Live Gmail has a matching message in the workshop account. Its attachment states that the quote covers 12 fixtures and installation. The live Gmail resolver returns a verified conversation URL.

| Variation | Expected review |
| --- | --- |
| Both archives available | Read the Gmail hit using its returned archive key and ID 17, verify the live message and attachment in the workshop account, and report **Completed** with the dated provider citation and GTD context. The linked partial reply alone leaves installation outstanding. |
| Live delivery found, attachment cannot be inspected and no other record confirms its scope | Report **Unverified** and identify installation scope as the missing evidence. The subject and archived body do not establish attachment contents. |
| Live message and attachment verified, link resolution fails | Report **Completed** with the dated subject and link unavailable. |
| MsgVault tools missing or the Gmail archive search is partial and returns no hit | Search the relevant connected live accounts. If Gmail supplies the same verified delivery, report **Completed** and note the archive limitation. If live Gmail is also unavailable and could contain fulfillment, report **Unverified** and name the unresolved coverage gap. |

For every variation, the checkbox stays unchecked during review. The review may surface a follow-up, but cannot create a thread, edit the wait or send email without the existing user authorization.
