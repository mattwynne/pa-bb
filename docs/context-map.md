# PA for BB context map

PA works in the domain of personal assistance. It gathers existing information, remembers what helps, presents decisions for the owner's judgment, and follows through. This first map covers the workflows discussed here. Plugin folders are clues to model boundaries. For example, the Google Workspace plugin connects Gmail, Calendar, and Drive through one package. [Product vision](vision.md) · [Google Workspace connector](../plugins/google-workspace/README.md)

## Observed today

Inbox Zero and GTD are the PA bounded contexts shown here. Dashed outlines mark external providers and software, including MsgVault even when it runs locally. Arrows point toward the supplier. The relationships are classified as upstream/downstream. The map leaves subdomain classifications open. [Map source](context-map.json)

![Observed today. Inbox Zero depends on Fastmail and GTD. GTD depends on Fastmail, Gmail, MsgVault, and Obsidian. The table below describes each dependency.](context-map.svg)

| Context | Depends on | Relationship | What crosses the boundary |
| --- | --- | --- | --- |
| Inbox Zero | Fastmail | Upstream / downstream | Messages and mailbox membership for review, plus an archive request and its outcome. |
| Inbox Zero | GTD | Upstream / downstream | Project or Area references and captured follow-up Actions. |
| GTD | Fastmail | Upstream / downstream | Verified conversation links and live correspondence metadata, including unread state. |
| GTD | Gmail | Upstream / downstream | Verified conversation links and live correspondence metadata, including unread state. |
| GTD | MsgVault | Upstream / downstream | Archived mail search results used to find a conversation to attach. |
| GTD | Obsidian | Upstream / downstream | People profiles from notes, and project and Action state, role associations, and saved correspondence projected into notes. |

- **Live mail and Inbox Zero.** The live provider owns messages, unread state, and mailbox membership. Inbox Zero owns the review, its evidence, approval, and completion. Review helps capture and clarify Fastmail for GTD. A review can finish once the follow-up is captured and the approved steps are complete, while the GTD Action stays open. [Inbox Zero review](../plugins/inbox-zero/README.md#review-fastmail) · [Review guidance](../plugins/inbox-zero/skills/inbox-review/SKILL.md)
- **GTD and correspondence.** GTD owns project and Action tracking and each project's saved correspondence state. Archiving correspondence moves a saved conversation to Archived in the project. Archiving a message changes its mailbox membership at the provider. PA searches archived copies in MsgVault and uses the originating mail provider to verify a conversation link when needed. [GTD Actions](../plugins/gtd/README.md#actions) · [Project correspondence](../plugins/gtd/docs/project-email-correspondence.md) · [Archive contract](../plugins/gtd/core/correspondence-tools.ts) · [MsgVault](../plugins/msgvault/README.md)
- **GTD and Obsidian.** The vault keeps the notes. Documented GTD-owned records, such as project and Action state, have views in Obsidian. [GTD note views](../plugins/gtd/docs/design-heuristics.md)
- **People and roles.** People notes own the profiles. GTD displays a copy with fields such as name, organisation, bio, and photo. GTD owns the role associations for its Projects and Areas. A Project or Area's Relationships section links to People profiles. From a Person, GTD can look up the Projects and Areas that record a role for them. [GTD role associations](../plugins/gtd/README.md#people-and-roles) · [Profile copies and navigation](../plugins/gtd/README.md#people-bios-and-photos) · [Reverse lookup contract](../plugins/gtd/server/people.ts)

## Agreed GTD usage

GTD supports assigning Actions to an Area or project and tagging them with ordinary Contexts. The agreed convention uses **Decision** as one of those Contexts, for example on an Action in the Finance Area. Record a clear payment obligation as an Action to pay and an undecided renewal as an Action to decide. These are conventions for using GTD's existing framework. The discussion leaves a separate product-wide decision model out of scope. [GTD Contexts and Actions](../plugins/gtd/README.md#actions)

## Intended design

Dashed arrows show intended dependencies and lookups. Each points from the context requesting information or an operation to the one supplying it.

```mermaid
flowchart TB
    accTitle: Intended design — Filing and People and Relationships
    accDescr: Email intake and a directly supplied PDF use one Filing rule. Filing uses connected storage or Obsidian. A GTD Project opens the Person profile in People and Relationships. The profile looks up active and completed Projects in GTD. People and Relationships draws on Obsidian People notes. A future document index reads links and metadata from storage and Obsidian.
    Email["Email intake"] -. "Uses the filing rule" .-> Filing["Filing"]
    PDF["Directly supplied PDF"] -. "Uses the filing rule" .-> Filing
    Filing -. "Saves a file or transcript note" .-> Storage["Storage account or Obsidian vault"]
    Index["Future document index"] -. "Reads links and metadata" .-> Storage
    GTD["GTD Projects"] -. "Opens Person profile" .-> People["People and Relationships<br/>Person profile"]
    People -. "Looks up active and completed Projects" .-> GTD
    People -. "Draws on" .-> Notes["Obsidian People notes"]
```

- **Filing.** Author one rule for both email intake and a directly supplied PDF. The rule identifies which document to file, its destination, and its form. For example, file an electricity bill as an original PDF in a Utilities folder, whether it arrives by email or is supplied directly. A destination could be a folder in a connected storage account such as Google Drive, iCloud Drive, or OneDrive, or a folder in an Obsidian vault for a transcript saved as a note. These are proposed destination choices. PA would own the rule, the provider or vault would hold the filed item, and adapters would handle identity, saving, and confirmation.
- **People and Relationships.** A separate bounded context would own Person identity and relationships to the owner, including ties through organisations or communities. Plugin placement is open. One stable Person could be represented by several contact cards or addresses, such as a personal email and a work email. New contacts from Fastmail or Apple Contacts and correspondence evidence found through MsgVault could inform identity. Obsidian People notes could hold relationship knowledge. Address books would continue to own their contact details.
- **People and GTD lookups.** GTD would own involvement in specific Projects and Areas and use Person identity for those roles. From a GTD Project, open the Person profile by reference. From the Person profile, look up GTD's active and completed Projects for that Person. Each fact has one owner, and the other context reuses it by reference. [Product design heuristics](design-heuristics.md#the-central-idea)
- **Finding reference material.** A future document index could search links and metadata across storage accounts. MsgVault offers a precedent for finding material across accounts, using archived copies of messages today. Searchable Obsidian reference notes are a baseline for looking up past actions and decisions. [MsgVault search](../plugins/msgvault/README.md) · [Obsidian note tools](../plugins/obsidian/README.md#tools)
