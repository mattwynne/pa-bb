This lexicon records PA for BB terminology. Entries identified as agreed retain their established wording. The other definitions are working language. Look up a term in the model where it is used, or propose a definition if the meaning is missing or unclear. **Inbox Zero** and **GTD** are observed PA contexts. **BB** is the host platform, and **Provider Email** and **Calendar** are external models PA uses today. **Filing**, **People and Relationships**, and **Correspondence** describe intended PA models. **Knowledge** is a candidate intended context with proposed terms. Open questions record choices still to be made. See the [context map](context-map.md) for observed dependencies and examples of intended designs.

## Open Questions on context placement

- *Idea not yet pursued.* A **Decision record** preserves a choice already made, the circumstances and pressures at the time, relevant alternatives, the trade-offs, and source evidence where available. It is useful even when the PA has nothing to execute. Should it live in Knowledge or elsewhere, and does it need its own bounded context?
- An **Activity record** records what the PA attempted and the outcome, such as a calendar write that failed. A technical failure can be surfaced through the PA without creating a GTD Action by default. Where should the activity record live?
- A **Standing permission** gives the PA ongoing authority to act within a stated scope. Which model owns it, and when may the PA act automatically? Moving a private reminder and sending a revised invite can require different permissions.
- An **Attention request** asks the owner for judgment or help. It can surface through a GTD Action, a BB Thread Question, or a future notification channel, depending on the work and the urgency. What warrants an interruption, and which channels should the PA use?
- A future **Document index** would make filed material findable through links and searchable metadata across storage providers and vaults. What should it index, and where does that responsibility belong?

# BB

**Host platform used today.** BB owns agent Threads, their history and lifecycle, and pending interactions with the owner. Inbox Zero can use a BB Thread to prepare a Plan and carry it out after Approval. A GTD Project or Area can link to a BB Thread while continuing to own the work tracked in GTD.

- A **BB Thread** is a conversation with an agent in BB, with its own history and lifecycle. BB calls it a **Thread**.
- A **BB Project** groups Threads and can give them a working context, such as a code checkout.
- A **Thread Question** is a pending interaction on a BB Thread that asks the owner for a response.
- An **Attention indicator** is the BB signal beside a Thread that draws the owner's attention to activity or a pending interaction.
- A **Checklist** is the ordered list of steps and progress shown in a BB Thread.

# Inbox Zero

**Observed PA context.** Inbox Zero helps the owner decide how to handle mail and capture work in GTD. The provider owns messages and Mailbox membership. GTD owns Projects, Areas and Actions.

**Agreed language.** You review a Topic. You approve a Plan. A Conversation can concern several Topics, and a Topic can span many Conversations. The same Topic can lead to several Plans over time. Each later Plan needs its own Approval.

- A **Mailbox** is a provider-managed collection of email that an Inbox Zero Pipeline can act on.
- A **Pipeline** continuously picks up and processes email in a specific Mailbox. Inbox Zero calls it a **Mailbox** in the UI and uses the provider’s mailbox name to identify it.
- A **Topic** is an enduring subject of correspondence with at most one outstanding Plan across configured Mailboxes in a Fastmail account.
- An **Association** links a Topic to the one existing GTD Project or Area that represents it, if any.
- An **Uncaptured Topic** is a Topic with no established GTD representation.
- **Related Topics** are Topics you benefit from reviewing together while deciding on each Plan independently.
- A **Plan** sets out the steps Inbox Zero proposes in order, including the exact messages affected and any archive choice. Its **heading** tells you what matters now. It can share news, offer advice or ask a question when a choice would help. The Topic title stays the same across Plans.
- **Approval** is the owner’s permission to carry out only the displayed version of a Plan, with the exact messages and archive choice shown.
- A **preference** is exact wording approved for future recommendations in a particular Mailbox and saved after the promised outcome is verified.
- **Done** is the state of a Plan whose effects, including any final archive, are verified. Its result remains in Activity and Done. The BB Thread can be archived when idle and free of outstanding work.
- An **Email handling rule** is a standing instruction about what to do with mail matching stated conditions, such as archiving it or moving it to Trash.

Correcting which Topics a Conversation concerns can reveal a separate, possibly Uncaptured Topic without changing the original Topic’s Association. Changing the Association changes which GTD Project or Area represents the Topic.

A missing Association alone does not mean a Topic is uncaptured. You may have removed the Association, or Inbox Zero may still be checking GTD.

One email can call for independent decisions. Each Plan can cover that email, but Inbox Zero counts it once. Citing an email as evidence alone creates no work.

Only the last outstanding Plan for a shared email offers to archive it. Inbox Zero keeps the email until the other Plans are done and all other steps in the last Plan have succeeded. It then archives the email once under that Plan’s explicit Approval and verifies the result before marking the Plan done.

## Open Questions

- When should Inbox Zero ask you to confirm that several whole Conversations belong together in one Plan? [Iteration 009](../plugins/inbox-zero/docs/iterations/009-topic-discovery/spec.md#what-to-decide-before-planning) proposes grouping them when a correction in any of them would change the same decision.

# GTD

**Observed PA context.** GTD owns Areas, Projects, Actions, and a person's involvement in particular work. Once Inbox Zero carries out a Plan, the Topic can continue and an Action captured in GTD can stay open. In the intended design, GTD can link its work to People and Communities and use the time supplied by Calendar when an Action explicitly follows a meeting.

GTD owns the links between Projects and Correspondence Threads, along with each Project’s correspondence state. The external service owns the conversation and its messages.

- An **Area** is an ongoing responsibility you want to maintain, such as Finance.
- A **Project** is an outcome you intend to achieve that calls for more than one Action.
- An **Action** is a specific piece of work to track, belonging to a Project or an Area.
- A **Next Action** is open work that can be taken up next.
- A **Waiting For** is a follow-up you track while someone else owes an answer or outcome.
- A **Context** is a label you can use to find Actions that fit the situation you are in.
- **Capture** is getting something that has your attention into GTD, the trusted system. Mailbox membership alone says nothing about whether GTD already records the work.
- **Clarify** is deciding what something you captured means and whether it calls for any work.
- **Organize** is putting the result of Clarifying where you can find it or act on it.
- **Reference** is material you keep to look up later, such as a saved bill or meeting transcript.
- A **Role** describes a Person's involvement in a particular Project or Area.
- A **Linked BB thread** is a reference from a GTD Project or Area to a Thread where the owner and the PA discuss or work on it.
- A **Correspondence Thread** is a conversation in an external email or messaging service that GTD can link to a Project, such as a Fastmail, Gmail, or Slack thread.

Correspondence Thread is the agreed term for the external exchange. GTD saves links to Fastmail and Gmail Conversations, using provider, account, and thread identity when verified. The saved URL opens the exchange. Fastmail can project the links for Active Projects into mailbox labels. The Project's **Correspondence** panel shows those saved links with their Active, Archived, or Snoozed state in GTD. Archiving a saved link changes its state in the Project. [GTD project correspondence](../plugins/gtd/docs/project-email-correspondence.md)

## Open Questions

- Where does a Project's saved link need a more specific label than the panel's **Correspondence**, given the intended cross-channel model?
- What should GTD call a Project or Area's link to a Community, and when should a related link be shown without saving a separate association?
- What term should describe Action timing such as “ready for the meeting” that follows changes to a specific Calendar event?

# Provider Email

**External model used today.** The live provider supplies message identity, Conversation membership, Mailbox membership, and read state. MsgVault retains searchable archived copies. Inbox Zero groups whole Conversations and distinguishes the exact messages a Plan affects from those used only as context. A Fastmail or Gmail Conversation can serve as a Correspondence Thread for a GTD Project.

- An **Email message** is one email identified in a provider account.
- A **Conversation** is the group of email messages the provider associates as one thread within an account.
- A **Mailbox** is a collection or membership grouping the provider uses to organise email within an account.
- **Archive** is a provider action that changes how an email is filed in the mailbox, such as moving it out of the Inbox.
- An **Archived copy** is the message retained for search in an archive such as MsgVault, with a link to the live Conversation only when that link can be verified.

# Filing

**Intended PA context.** Filing owns the rules for saving material as Reference whether it arrives by email or is supplied directly. Connected storage or a vault holds the saved item. Email handling remains with the mailbox workflow.

- A **Filing rule** is a standing instruction that says what to keep for Reference, where to keep it, and in what form.
- A **Filing destination** is the specific place where the material is saved, such as a folder in a connected storage account or Obsidian vault.
- A **Filed item** is the material saved for Reference at the Filing destination, such as a PDF in Google Drive or a Markdown transcript in Obsidian.

# Knowledge

**Candidate intended PA context.** Knowledge would capture and retrieve facts the PA maintains, with links to their sources and a way to record corrections. It could also look up and cite facts from their owning models. People and Relationships would own Person identity and relationships in the intended design, Calendar owns scheduled times, and GTD owns tracked work. Filing would decide what material to save and where. Obsidian is one possible storage provider for Knowledge.

- A **Recorded fact** (candidate) is a statement kept for later lookup with its source and any corrections, such as when an insurance policy was renewed.
- A **Source reference** (candidate) is a link to the evidence for a fact or summary, whose original remains with the service that holds it.
- A **Summary** (candidate) is an account of what one or more cited sources established.

Placement of the Decision record remains an [open question](#open-questions-on-context-placement).

# People and Relationships

**Intended PA context.** People and Relationships owns the PA's understanding of a Person's identity, Communities, and how the owner is connected to them. Address books own their own Contact cards, and GTD owns Roles and links to its work. Today People profiles belong to Obsidian People notes, and GTD shows a copy and supports looking up recorded GTD roles from a profile.

- A **Person** is one individual the PA can recognise across multiple Contact cards, addresses, and sources of evidence.
- A **Person profile** is the information the PA presents about a Person, with related GTD work looked up from GTD.
- A **Contact card** is an address-book record that may refer to a Person and carries details owned by that book.
- An **Identity match** associates a Contact card or other source with the Person it refers to.
- A **Community** is a group with one identity through which the owner may know people or do work, and whose page can look up related GTD Areas and Projects.
- An **Organisation** is a kind of Community where the distinction matters, such as a business the owner deals with.
- A **Connection** describes how the owner relates to a Person or Community, such as knowing someone through an association. A Person can have several separate Connections.
- An **Archived relationship** is a former Connection kept for history while related GTD work can continue.
- A **Prospect** is a potential customer in the owner's business relationship with an Organisation.
- A **Customer** is an Organisation that buys the owner's goods or services and keeps its identity if its business relationship changes.

## Open Questions

- Is **Connection** the preferred term for a relationship that may be direct or through a Community?
- Which distinctions between Organisation and other kinds of Community need their own behaviour?
- Where should the intended Person identity and relationship knowledge live, and how should it draw on existing People notes?
- What changes, if any, should the PA make in connected address books when it corrects an identity match? Address-book consolidation is deferred.

# Correspondence

**Intended PA context.** Correspondence supplies source evidence across channels such as email and messaging. The source service owns its original messages and its email Conversations. Inbox Zero recognises Topics across exchanges and decides which Conversations to consider when preparing a Plan. GTD owns a Project's saved link and its state, and the external exchange it points to is a Correspondence Thread in GTD's language.

- **Correspondence** is an exchange with people through one or more communication channels that the PA can refer to as evidence.
- A **Channel** is a medium or service through which people exchange messages, such as email or chat.
- A **Source reference** points back to the original message or Conversation so someone can check what was said, by whom, and when.
- An **Agreement** is a commitment expressed in Correspondence, such as agreeing to meet on Friday, even if the scheduled Calendar time still says Tuesday.

## Open Questions

- What should the PA call each source exchange, and when should it associate exchanges across channels with the same matter? The provider's email Conversation stays identifiable.
- Should the PA keep a separately identifiable Agreement, or use the source reference on the relevant Decision record or Activity record?

# Calendar

**External model used today, with intended links to other models.** Calendar owns scheduled time and appointment state. Correspondence supplies evidence of what people agreed, and GTD owns any preparation Action. The intended design can let an explicit “ready for the meeting” Action follow a rescheduled appointment.

- A **Calendar event** is a scheduled entry whose time and state come from the calendar service.
- A **Meeting** is a Calendar event for an appointment with other people.
- A **Scheduled time** is the time currently recorded for a Calendar event.
- A **Reminder** in this design is a private scheduled prompt for the owner.
- An **Invite** is a calendar invitation or update delivered to a participant.
