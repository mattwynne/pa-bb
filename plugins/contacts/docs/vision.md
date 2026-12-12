# Contacts for BB

Find the right contact card wherever it lives, see which address book owns it, and clean up duplicates. Contacts gives BB a common way to look up and update cards through provider adapters. Each address book remains authoritative for its own cards. The user chooses where to consolidate them, for example Fastmail.

## Who holds what

![Contacts vision. The BB agent uses Contacts, MsgVault, and Obsidian. Provider adapters connect Contacts to owning address books. GTD reads roles from Obsidian, which can reference specific cards. MsgVault holds email and imported conversations and receives identities from LinkedIn exports.](contact-ownership.svg)

- **Contacts** resolves references to specific cards and reports which books it could check. A reference identifies the provider, account, book, and card. Apple Contacts can display a Fastmail book alongside iCloud and local books, so two routes to the same book should appear as one source.
- **MsgVault** holds communications history and can connect observed email addresses and handles to curated person profiles. A LinkedIn connection or an email signature can help identify someone. MsgVault archives email and imported conversations and can import observed identities from a LinkedIn connections export. BB can use that evidence in a review before saving a card or linking an identity. [PA’s MsgVault integration](../../msgvault/README.md)
- **Obsidian** is where people can read and write person notes. A note can capture how you know someone, what is worth remembering, and references to cards or conversations. Project records hold each person’s role in that project. GTD reads those relationships from its configured project source, currently Obsidian. [GTD vision](../../gtd/docs/vision.md)

An adapter can read Apple address books through Contacts on a Mac, including cards stored only on that Mac. iCloud Drive sync handles vault files. Access to iCloud Contacts is a separate integration. [iCloud Drive plugin](../../icloud/README.md)

## First use

Start with a read-only search across Fastmail and the Apple books the user selects. Show each matching card with its source and explain possible matches. An exact email address can find a card under an unexpected name. A shared name calls for review. Distinguish an unavailable book from a book with zero matches. Add Google through the same interface when needed.

Then let the user consolidate one person at a time. Preserve fields and group memberships the user did not choose to change. Show the proposed destination card before saving, and read it back before offering to remove any source cards.

![Consolidation proceeds from a read-only search to approval of destination changes, then saving and verifying the destination card, and finally showing the result and remaining source cards.](contact-consolidation.svg)

1. The user asks BB to find a person's cards. Contacts searches the selected address books by name or email and reports matching cards, their groups, and their owning books.
2. BB shows the proposed destination changes and the field and group differences. The user approves the destination changes before Contacts applies them.
3. Contacts writes the approved changes through the destination adapter and reads back the card to verify the result.
4. BB shows the saved destination card and the remaining source cards.
