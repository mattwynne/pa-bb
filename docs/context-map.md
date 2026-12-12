# PA for BB context map

PA works in the domain of personal assistance. It gathers existing information, remembers what helps, presents decisions for the owner's judgment, and follows through. This first map covers the workflows discussed here. Plugin folders are clues to model boundaries. For example, the Google Workspace plugin connects Gmail, Calendar, and Drive through one package. [Product vision](vision.md) · [Google Workspace connector](../plugins/google-workspace/README.md)

## Observed today

Arrows point from the context that uses information or an operation to the context that supplies it.

```mermaid
flowchart TB
    accTitle: Current context map for mail review, GTD, and reference
    accDescr: Inbox Zero uses Fastmail for review and GTD to capture follow-up. GTD uses live mail for correspondence status, MsgVault for finding conversations, and Obsidian for People profiles and note views. MsgVault uses live mail to verify links.
    Review["Inbox Zero"] -->|"Reviews Fastmail"| Mail["Live mail provider"]
    Review -->|"Captures follow-up"| GTD["GTD"]
    GTD -->|"Reads correspondence status"| Mail
    GTD -->|"Finds mail to attach"| Archive["MsgVault"]
    Archive -->|"Verifies original links"| Mail
    GTD -->|"Reads profiles and updates note views"| Notes["Obsidian"]
```

- **Live mail and Inbox Zero.** The live provider owns messages, unread state, and mailbox membership. Inbox Zero owns the review, its evidence, approval, and completion. Review helps capture and clarify Fastmail for GTD. A review can finish once the follow-up is captured and the approved steps are complete, while the GTD Action stays open. [Inbox Zero review](../plugins/inbox-zero/README.md#review-fastmail) · [Review guidance](../plugins/inbox-zero/skills/inbox-review/SKILL.md)
- **GTD and correspondence.** GTD owns project and Action tracking and each project's saved correspondence state. Archiving correspondence moves a saved conversation to Archived in the project. Archiving a message changes its mailbox membership at the provider. MsgVault searches archived copies and can verify a link to a conversation in the originating live mailbox when needed. [GTD Actions](../plugins/gtd/README.md#actions) · [Project correspondence](../plugins/gtd/docs/project-email-correspondence.md) · [Archive contract](../plugins/gtd/core/correspondence-tools.ts) · [MsgVault](../plugins/msgvault/README.md)
- **GTD and Obsidian.** The vault keeps the notes. Documented GTD-owned records, such as project and Action state, have views in Obsidian. GTD also owns associations that assign people roles on projects and Areas. People notes own the profiles. GTD displays a copy with fields such as name, organisation, bio, and photo. [GTD note views](../plugins/gtd/docs/design-heuristics.md) · [People and roles](../plugins/gtd/README.md#people-and-roles) · [Profile copies](../plugins/gtd/README.md#people-bios-and-photos)

## Agreed GTD usage

GTD supports assigning Actions to an Area or project and tagging them with ordinary Contexts. The agreed convention uses **Decision** as one of those Contexts, for example on an Action in the Finance Area. Record a clear payment obligation as an Action to pay and an undecided renewal as an Action to decide. These are conventions for using GTD's existing framework. The discussion leaves a separate product-wide decision model out of scope. [GTD Contexts and Actions](../plugins/gtd/README.md#actions)

## Proposed boundaries

Dashed arrows show proposed dependencies, with the same direction as in the current map.

```mermaid
flowchart TB
    accTitle: Proposed Filing and People and Relationships boundaries
    accDescr: Email intake and a directly supplied PDF use one Filing rule. Filing uses connected storage or Obsidian. GTD uses identity from People and Relationships, which draws on Obsidian People notes. A future document index reads links and metadata from storage and Obsidian.
    Email["Email intake"] -. "Uses the filing rule" .-> Filing["Filing"]
    PDF["Directly supplied PDF"] -. "Uses the filing rule" .-> Filing
    Filing -. "Saves a file or transcript note" .-> Storage["Storage account or Obsidian vault"]
    Index["Future document index"] -. "Reads links and metadata" .-> Storage
    GTD["GTD"] -. "Uses identity for roles" .-> People["People and Relationships"]
    People -. "Draws on" .-> Notes["Obsidian People notes"]
```

- **Filing.** Author one rule for both email intake and a directly supplied PDF. The rule identifies which document to file, its destination, and its form. For example, file an electricity bill as an original PDF in a Utilities folder, whether it arrives by email or is supplied directly. A destination could be a folder in a connected storage account such as Google Drive, iCloud Drive, or OneDrive, or a folder in an Obsidian vault for a transcript saved as a note. These are proposed destination choices. PA would own the rule, the provider or vault would hold the filed item, and adapters would handle identity, saving, and confirmation.
- **People and Relationships.** This boundary would cover who someone is and how they relate to the owner across workflows. GTD's project and Area roles and an address book's contact details serve their own purposes. Obsidian People notes are a natural proposed source of relationship knowledge.
- **Finding reference material.** A future document index could search links and metadata across storage accounts. MsgVault offers a precedent for finding material across accounts, using archived copies of messages today. Searchable Obsidian reference notes are a baseline for looking up past actions and decisions. [MsgVault search](../plugins/msgvault/README.md) · [Obsidian note tools](../plugins/obsidian/README.md#tools)
