# PA for BB context map

PA works in the domain of personal assistance. It gathers existing information, remembers what helps, presents decisions for the owner's judgment, and follows through. This first map covers the workflows discussed here. Plugin folders are clues to model boundaries. For example, the Google Workspace plugin connects Gmail, Calendar, and Drive through one package. [Product vision](vision.md) · [Google Workspace connector](../plugins/google-workspace/README.md)

## Observed today

Inbox Zero and GTD are the PA bounded contexts shown here. Dashed outlines mark systems outside those contexts, including BB, the host platform, and MsgVault, which can run locally. Arrows point from each dependent context toward its supplier. The arrows show upstream/downstream dependencies. The map leaves subdomain classifications open. [Map source](context-map.json)

![Observed PA dependencies. Inbox Zero and GTD both point to BB, the host platform outside PA's bounded contexts. Inbox Zero also points to Fastmail and GTD. GTD also points to Fastmail, Gmail, MsgVault, and Obsidian. Dashed outlines mark outside systems.](context-map.svg)

| Context | Depends on | Relationship | What crosses the boundary |
| --- | --- | --- | --- |
| Inbox Zero | Fastmail | Upstream / downstream | Messages and mailbox membership for each Review, plus an archive request and its outcome. |
| Inbox Zero | GTD | Upstream / downstream | Project or Area references and captured follow-up Actions. |
| Inbox Zero | BB | Upstream / downstream | Threads where a Review's Plan is prepared and carried out, with its steps and progress displayed by the Checklist extension. [Inbox Zero review](../plugins/inbox-zero/README.md#review-fastmail) |
| GTD | BB | Upstream / downstream | Thread references for Projects and Areas, and requests to start work on an Action in a thread. [Thread associations](../plugins/gtd/README.md#sidebar-and-thread-associations) · [Start a thread](../plugins/gtd/README.md#actions) |
| GTD | Fastmail | Upstream / downstream | Verified thread identity, mail metadata, and the opt-in project label projection. |
| GTD | Gmail | Upstream / downstream | Verified conversation links and live correspondence metadata, including unread state. |
| GTD | MsgVault | Upstream / downstream | Archived mail search results used to find a conversation to attach. |
| GTD | Obsidian | Upstream / downstream | People profiles from notes, and project and Action state, role associations, and saved correspondence projected into notes. |

BB owns agent threads, their conversation history, and their lifecycle. It supports questions, pending interactions, and attention indicators. The Checklist extension displays proposed steps and progress in the Review's BB Thread. GTD can link Projects and Areas to BB threads and start work on an Action in a thread. GTD owns the tracked Projects, Areas, and Actions and records changes to them through its own operations. [BB thread history](references/bb-configuration.md#thread-timeline-window)

- **Live mail and Inbox Zero.** The live provider owns messages, unread state, and mailbox membership. The [current implementation](../plugins/inbox-zero/deck-registration.ts) calls a group on the board a Topic. Inbox Zero groups whole Conversations and distinguishes the messages a Plan affects from supporting evidence. In the [agreed language](lexicon.md#inbox-zero), you review a Topic and approve a Plan. Approval covers only the displayed version, exact messages and archive choice. A captured GTD Action can stay open after the Plan is done. [Handle Fastmail in Inbox Zero](../plugins/inbox-zero/README.md#review-fastmail) · [Agent guidance](../plugins/inbox-zero/skills/inbox-review/SKILL.md)
- **GTD and correspondence.** GTD owns project and Action tracking and each project's saved correspondence state. Archiving correspondence moves a saved conversation to Archived in the project. Archiving a message changes its mailbox membership at the provider. PA searches archived copies in MsgVault and uses the originating mail provider to verify a conversation link when needed. [GTD Actions](../plugins/gtd/README.md#actions) · [Project correspondence](../plugins/gtd/docs/project-email-correspondence.md) · [Archive contract](../plugins/gtd/core/correspondence-tools.ts) · [MsgVault](../plugins/msgvault/README.md)
- **GTD and Obsidian.** The vault keeps the notes. Documented GTD-owned records, such as project and Action state, have views in Obsidian. [GTD note views](../plugins/gtd/docs/design-heuristics.md)
- **People and roles.** People notes own the profiles. GTD displays a copy with fields such as name, organisation, bio, and photo. GTD owns the role associations for its Projects and Areas. A Project or Area's Relationships section links to People profiles. From a Person, GTD can look up the Projects and Areas that record a role for them. [GTD role associations](../plugins/gtd/README.md#people-and-roles) · [Profile copies and navigation](../plugins/gtd/README.md#people-bios-and-photos) · [Reverse lookup contract](../plugins/gtd/server/people.ts)

With the optional Google Workspace connector enabled and a Drive account connected, PA can upload a requested document to a Google Drive folder the account can write to. [Google Drive file uploads](../plugins/google-workspace/README.md#using-it)

## Agreed GTD usage

GTD supports assigning Actions to an Area or project and tagging them with ordinary Contexts. The agreed convention uses **Decision** as a Context for open Actions that need judgment, for example in the Finance Area. Record a clear payment obligation as an Action to pay and an undecided renewal as an Action to decide. A lasting Decision record serves a different purpose, described below. [GTD Contexts and Actions](../plugins/gtd/README.md#actions)

## Intended design

Thick outlines mark the PA models in this design. Dashed arrows point toward the context or system supplying the information or operation.

![Intended design. Email intake and a directly supplied PDF use one Filing rule. Filing saves files to Google Drive or transcript notes to an Obsidian vault. A future index looks up links and metadata. GTD Projects open Person profiles, which look up active and completed Projects and draw on Obsidian People notes.](context-map-intended.svg)

### Inbox Zero and GTD

A Conversation can concern several Topics, and a Topic can span many Conversations and lead to several Plans over time. You can review Related Topics together and approve each Plan independently. When one email calls for two decisions, Inbox Zero counts it once and offers to archive it only in the last outstanding Plan.

Before planning, Inbox Zero should automatically associate a Topic with the unambiguous existing GTD Project or Area that represents it, respecting owner corrections and removals. GTD remains authoritative. An Area can explain why an Uncaptured Topic matters while the specific outcome still needs a Project. An Association alone creates no work, files no correspondence and changes no BB Thread link. Correcting which Topics a Conversation concerns can reveal another Topic without changing the original Association. [Iteration 009](../plugins/inbox-zero/docs/iterations/009-topic-discovery/spec.md) will show what has changed since the previous Plan for the Topic.

### Filing and Reference

A Filing rule says which material to keep for Reference, where to keep it, and in what form. The same rule can save an electricity bill as an original PDF in a Utilities folder whether it arrives by email or is supplied directly. PA owns the rule. The filing destination is outside Filing's model. The sketch shows Google Drive for files and an Obsidian vault for transcript notes. Other file destinations could include iCloud Drive or OneDrive. Adapters handle identity, saving, and confirmation.

Archiving the email after saving its attachment is a mailbox decision. Filing covers the save itself. Monitoring or responding to later Google Drive moves is outside this scope. A future document index could search links and metadata across storage accounts. MsgVault offers a precedent for finding material across accounts, using archived copies of messages today. Searchable Obsidian reference notes are a baseline for looking up past actions and decisions. [MsgVault search](../plugins/msgvault/README.md) · [Obsidian note tools](../plugins/obsidian/README.md#tools)

### People, Communities, and GTD

People and Relationships owns PA's stable Person identity across contact cards and addresses. It also owns Communities and the owner's personal and organisational connections, including former relationships. An Organisation is a kind of Community where that distinction helps, for example in business relationships. Each group has one identity. The same Person can have separate connections to the owner through several groups. Obsidian People notes could hold relationship knowledge. Plugin placement remains open. Address books own their contact details, and cross-provider address-book changes are deferred.

A Community page could show the people known through it and look up related Areas and active or completed Projects in GTD. From a GTD Project, open the Person profile by reference. From the Person profile, look up their active and completed Projects in GTD. GTD owns each Area or Project link and the involvement it records. Archiving a relationship leaves related work and historical roles intact. Correct a mistaken Person match in People and Relationships, and make any resulting correction to a GTD link in GTD. An unresolved choice can become an Action in the relevant Project or Area. [Product design heuristics](design-heuristics.md#the-central-idea)

### Correspondence, Calendar, and GTD

![Intended meeting example. Correspondence supplies the source agreement, Calendar holds the scheduled time, and GTD holds the preparation Action. A Decision record can link to the source. An activity record describes the attempted calendar write and its outcome.](context-map-meeting.svg)

Correspondence supplies source evidence from available channels, such as email or messaging. Calendar owns the scheduled time. If the conversation says Friday and Calendar still shows Tuesday, retain both facts. Keep a record of what changed and why, with a link to the source conversation.

GTD owns the Action to prepare for the meeting. Timing explicitly set to “ready for the meeting” can follow the rescheduled event. A cancellation leaves the question of what to do with the work open.

### Decisions, activity, and attention

A lasting Decision record captures the circumstances and pressures at the time, the choice made, relevant alternatives, and the implications. It records what becomes easier, harder, or riskier. It is useful even when there is no operation to carry out. Whether Decision records need their own bounded context and where they live remain open.

An activity record reports what PA attempted and the outcome, for example a calendar write that failed. A failed attempt alone does not create a GTD Action. Surface unresolved substantive choices through GTD where appropriate. A BB question or another attention channel can bring a choice to the owner's attention while the question or work has its own durable home.

A private reminder and an update sent to an invitee can merit different permissions. Exact automation permissions, notification thresholds and channels, and the placement of standing permission and activity policies remain open.
