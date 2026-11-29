# Contacts for BB

Find the right contact card wherever it lives, see which address book owns it, and clean up duplicates. Contacts gives BB a common way to look up and update cards through provider adapters. Each address book remains authoritative for its own cards. The user chooses where to consolidate them, for example Fastmail.

## Who holds what

```mermaid
flowchart LR
    BB["BB agent"] -->|Find, compare, and edit cards| Contacts["Contacts plugin"]
    Contacts -->|Read or write through adapters| Books["Fastmail, iCloud, Google, or local address books"]
    BB -->|Look up identities and correspondence| Archive["MsgVault"]
    BB -->|Read or capture context| Notes["Obsidian vault"]
    GTD["GTD"] -->|Read project roles| Notes
    Notes -.->|Store references to cards| Contacts
    Mail["Email and imported conversations"] -->|Archive| Archive
    LinkedIn["LinkedIn connections export"] -->|Import observed identities| Archive
```

- **Contacts** resolves references to specific cards and reports which books it could check. A reference identifies the provider, account, book, and card. Apple Contacts can display a Fastmail book alongside iCloud and local books, so two routes to the same book should appear as one source.
- **MsgVault** holds communications history and can connect observed email addresses and handles to curated person profiles. A LinkedIn connection or an email signature can help identify someone. BB can use that evidence in a review before saving a card or linking an identity. [PA’s MsgVault integration](../../email/README.md)
- **Obsidian** is where people can read and write person notes. A note can capture how you know someone, what is worth remembering, and references to cards or conversations. Project records hold each person’s role in that project. GTD reads those relationships from its configured project source, currently Obsidian. [GTD vision](../../gtd/docs/vision.md)

An adapter can read Apple address books through Contacts on a Mac, including cards stored only on that Mac. iCloud Drive sync handles vault files. Access to iCloud Contacts is a separate integration. [iCloud Drive plugin](../../icloud/README.md)

## First use

Start with a read-only search across Fastmail and the Apple books the user selects. Show each matching card with its source and explain possible matches. An exact email address can find a card under an unexpected name. A shared name calls for review. Distinguish an unavailable book from a book with zero matches. Add Google through the same interface when needed.

Then let the user consolidate one person at a time. Preserve fields and group memberships the user did not choose to change. Show the proposed destination card before saving, and read it back before offering to remove any source cards.

```mermaid
sequenceDiagram
    actor User
    participant BB
    participant Contacts
    participant Books as Address books
    User->>BB: Find this person’s cards
    BB->>Contacts: Search by name or email
    Contacts->>Books: Read matching cards and groups
    Books-->>Contacts: Cards and their owning books
    Contacts-->>BB: Matches and proposed destination changes
    BB-->>User: Show field and group differences
    User->>BB: Approve the destination changes
    BB->>Contacts: Apply the approved change
    Contacts->>Books: Write and read back the destination card
    Contacts-->>BB: Report the verified result
    BB-->>User: Show the saved card and remaining source cards
```
