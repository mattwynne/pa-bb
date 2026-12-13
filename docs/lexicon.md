This lexicon records agreed domain terms by bounded context. Look up a term here, or propose a definition when the context uses a word that is missing or unclear.

# Inbox Zero

Inbox Zero owns the work of preparing email for review and applying review decisions. The mail provider owns the mailboxes, messages, and mailbox membership. See the [context map](context-map.md) for those boundaries.

- A **Mailbox** is a provider-managed collection of email that an Inbox Zero Pipeline can act on.
- A **Pipeline** continuously picks up and processes email in a specific Mailbox. Inbox Zero calls it a **Mailbox** in the UI and uses the provider’s mailbox name to identify it.
- A **Topic** is one or more whole email conversations that Inbox Zero reviews together as a single matter. All emails in a conversation belong to the same Topic.

# GTD

GTD owns the links between Projects and Correspondence Threads, along with each Project’s correspondence state. The external service owns the conversation and its messages.

- A **Correspondence Thread** is a conversation in an external email or messaging service that GTD can link to a Project, such as a Fastmail, Gmail, or Slack thread.
