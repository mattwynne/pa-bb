Feature: A Project's saved conversations are GTD's
  GTD keeps each Project's saved email conversations: active, archived, and snoozed with the date each returns, each list
  in its order. A change is one transaction and shows at once, with Obsidian offline. The projection writes the Project
  note's three conversation sections and nothing else. An edit made to those sections in Obsidian is taken in when the
  TODO audit next reads the note, about every 11 minutes at today's counts, while GTD's list has not changed since GTD
  last wrote or read them; when both changed, nothing is overwritten. Unread mail is looked up live and never stored.
  Archived has no limit. The note shows the newest archived conversations that fit, oldest first; pages and tools show
  them all, newest first. Only a line the note showed can be taken out of GTD by the note.

  Rule: Changing conversations

    Background:
      Given a GTD catalog with the Active Project "Paint the fence"
      And GTD has imported its conversations "active: Quote, Invoice"

    Scenario: An added conversation is shown at once and after a restart
      When I add the conversation "Receipt" to "Paint the fence"
      Then the conversations of "Paint the fence" are "active: Quote, Invoice, Receipt"
      When GTD restarts
      Then the conversations of "Paint the fence" are "active: Quote, Invoice, Receipt"
      And the journal records the conversation changes "add"

    Scenario: Adding a conversation the Project already has returns it with its state
      When I archive "Quote" in "Paint the fence"
      And I add the conversation "Quote" to "Paint the fence"
      Then I am told it is already there, archived
      And the conversations of "Paint the fence" are "active: Invoice; archived: Quote"

    Scenario: Archiving, snoozing, changing the date and unsnoozing each show at once
      When I archive "Quote" in "Paint the fence"
      Then the conversations of "Paint the fence" are "active: Invoice; archived: Quote"
      When I snooze "Invoice" in "Paint the fence" until 2027-01-10
      Then the conversations of "Paint the fence" are "archived: Quote; snoozed: Invoice until 2027-01-10"
      When I snooze "Invoice" in "Paint the fence" until 2027-02-01
      Then the conversations of "Paint the fence" are "archived: Quote; snoozed: Invoice until 2027-02-01"
      When I unsnooze "Invoice" in "Paint the fence"
      Then the conversations of "Paint the fence" are "active: Invoice; archived: Quote"
      When I unsnooze "Quote" in "Paint the fence"
      Then the conversations of "Paint the fence" are "active: Invoice, Quote"
      And the journal records the conversation changes "archive, snooze, snooze, unsnooze, unsnooze"

    Scenario: In the evening in Vancouver a return date is judged by Vancouver's day, not UTC's
      Given it is 6:30 pm on 2026-12-09 in Vancouver, already 2026-12-10 in UTC
      When I snooze "Invoice" in "Paint the fence" until 2026-12-09
      Then the change is refused as date_due
      When I snooze "Invoice" in "Paint the fence" until 2026-12-10
      Then the conversations of "Paint the fence" are "active: Quote; snoozed: Invoice until 2026-12-10"
      When I snooze "Invoice" in "Paint the fence" until 2026-12-11
      Then the conversations of "Paint the fence" are "active: Quote; snoozed: Invoice until 2026-12-11"

    Scenario: A repeated change changes nothing and a reused request is refused
      When I archive "Quote" in "Paint the fence" twice with the same request
      Then the journal records the conversation changes "archive"
      When I reuse that request to archive "Invoice" in "Paint the fence"
      Then the change is refused as conflict
      And the conversations of "Paint the fence" are "active: Invoice; archived: Quote"

    Scenario: Archiving is never refused for room, even while Active is full
      Given "Paint the fence" has 39 active, 1 snoozed and 40 archived conversations
      When I add the archived conversation "One more" to "Paint the fence"
      And I archive the first active conversation
      Then the conversations of "Paint the fence" are "active: active 1..38; archived: archived 0..39, One more, active 0; snoozed: snoozed 0 until 2027-01-10"

    Scenario Outline: Active keeps at most 40 conversations with the snoozed ones counted
      Given "Paint the fence" has <active> active, <snoozed> snoozed and <archived> archived conversations
      When I <change>
      Then the change is refused as full
      And the journal records no conversation change

      Examples:
        | active | snoozed | archived | change                                   |
        | 39     | 1       | 0        | add another conversation                 |
        | 38     | 2       | 1        | unsnooze the first archived conversation |

    Scenario Outline: A snooze needs the mailbox to confirm no unread mail
      Given the mailbox reports <mail> for "Invoice"
      When I snooze "Invoice" in "Paint the fence" until 2027-01-10
      Then the change is refused as <reason>
      And the conversations of "Paint the fence" are "active: Quote, Invoice"

      Examples:
        | mail                   | reason           |
        | 2 unread messages      | unread           |
        | that it is unavailable | mail_unavailable |

    Scenario: Refreshing email returns due and unread snoozed conversations to Active once
      Given "Paint the fence" has the snoozed conversations "Receipt until 2026-12-09, Booking until 2027-01-10, Survey until 2027-01-10"
      And the mailbox reports 1 unread message for "Booking"
      When I refresh email for "Paint the fence"
      Then "Receipt, Booking" returned to Active
      And the conversations of "Paint the fence" are "active: Quote, Invoice, Receipt, Booking; snoozed: Survey until 2027-01-10"
      When I refresh email for "Paint the fence"
      Then nothing returned to Active
      And the journal records the conversation changes "unsnooze, unsnooze"

    Scenario: A conversation returned early and snoozed again to the same date returns again when due
      Given "Paint the fence" has the snoozed conversations "Booking until 2026-12-12"
      And the mailbox reports 1 unread message for "Booking"
      When I refresh email for "Paint the fence"
      Then "Booking" returned to Active
      Given the mailbox reports no unread messages for "Booking"
      When I snooze "Booking" in "Paint the fence" until 2026-12-12
      And it is noon on 2026-12-12
      And I refresh email for "Paint the fence"
      Then "Booking" returned to Active
      And the conversations of "Paint the fence" are "active: Quote, Invoice, Booking"

    Scenario: A conversation given a new date while email refreshes keeps it
      Given "Paint the fence" has the snoozed conversations "Receipt until 2026-12-09"
      And while the mailbox is asked about "Invoice", "Receipt" is snoozed in "Paint the fence" until 2027-02-01
      When I refresh email for "Paint the fence"
      Then nothing returned to Active
      And the conversations of "Paint the fence" are "active: Quote, Invoice; snoozed: Receipt until 2027-02-01"

    Scenario: A title is kept with single spaces, as a note reads it back
      When I add the conversation "Paint  quote" to "Paint the fence"
      Then the conversations of "Paint the fence" are "active: Quote, Invoice, Paint quote"

  Rule: Before the import

    Scenario: Until GTD has imported the conversations, nothing is shown or changed
      Given a GTD catalog with the Active Project "Paint the fence"
      Then the conversations of "Paint the fence" wait for the import
      When I add the conversation "Receipt" to "Paint the fence"
      Then the change is refused as not_read
      When GTD has imported its conversations "active: Quote"
      And I repeat that request
      Then the conversations of "Paint the fence" are "active: Quote, Receipt"

  @vault
  Rule: The projection and the take-in

    Background:
      Given a GTD catalog connected to a vault
      And the Active Project "Paint the fence" with a note and a companion folder
      And its note has the conversations "active: Quote, Invoice" and GTD has imported them

    Scenario: A change reaches the note's conversation sections and nothing else
      When I archive "Quote" in "Paint the fence"
      Then the note for "Paint the fence" has the conversations "active: Invoice; archived: Quote" and is otherwise unchanged
      And GTD shows nothing waiting for conversations
      And another projection pass writes nothing

    Scenario: An edit made in Obsidian is taken in once
      When someone changes the conversations in the note for "Paint the fence" to "active: Quote; archived: Invoice" in Obsidian
      And GTD checks the Project notes the TODO audit read
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Quote; archived: Invoice"
      And the journal records the conversation changes "conversations_observed"
      And nothing was written to the vault

    Scenario: An edit that changes only how the links are written is not an edit
      When someone rewrites the conversation links in the note for "Paint the fence" without angle brackets in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then the journal records no conversation change
      When I archive "Quote" in "Paint the fence"
      Then the note for "Paint the fence" keeps the rewritten line for "Invoice"
      And the note for "Paint the fence" keeps the rewritten line for "Quote"

    Scenario: A title GTD wrote reads back as its own, not as an edit
      When I add the conversation "Paint  quote" to "Paint the fence"
      And the projection runs
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Quote, Invoice, Paint quote"
      And the journal records the conversation changes "add"

    Scenario: A move cut short between its two section saves is finished by the next pass
      Given I archive "Quote" in "Paint the fence"
      And Obsidian goes away after the next section save
      When I unsnooze "Quote" in "Paint the fence"
      And the projection runs
      And the projection runs
      Then the note for "Paint the fence" has the conversations "active: Invoice, Quote"
      And GTD shows nothing waiting for conversations

    Scenario: When both changed, nothing is overwritten until they agree
      When someone changes the conversations in the note for "Paint the fence" to "active: Quote; archived: Invoice" in Obsidian
      And I archive "Quote" in "Paint the fence"
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Invoice; archived: Quote"
      And the note for "Paint the fence" has the conversations "active: Quote; archived: Invoice"
      And GTD shows that Obsidian is not yet updated for the conversations of "Paint the fence" because conversations_edited
      And the projection does not write the conversations of "Paint the fence"
      When someone changes the conversations in the note for "Paint the fence" to "active: Invoice; archived: Quote" in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then GTD shows nothing waiting for conversations

    Scenario Outline: Sections GTD cannot read as conversations hold the list and are never overwritten
      When someone <edit> in the note for "Paint the fence" in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then GTD shows that the conversations of "Paint the fence" wait because <reason>
      When I archive "Quote" in "Paint the fence"
      Then the conversations of "Paint the fence" are "active: Invoice; archived: Quote"
      And GTD shows that Obsidian is not yet updated for the conversations of "Paint the fence" because <reason>
      And the note for "Paint the fence" is as edited in Obsidian

      Examples:
        | edit                                                | reason                |
        | adds the line "Call the painter" to Active          | conversations_invalid |
        | adds a second Active conversations section          | section_unreadable    |
        | fills Active with 40 conversations and snoozes one more | conversations_invalid |

    Scenario: A note that comes to have an unresolved sync conflict holds the list, and an edit is taken in once it is resolved
      The TODO audit does not read a note with a sync conflict, so only a conflict that starts after its read is met here.

      When someone changes the conversations in the note for "Paint the fence" to "active: Quote; archived: Invoice" in Obsidian
      And Obsidian has an unresolved sync conflict on the note for "Paint the fence" just after the TODO audit reads it
      And GTD checks the Project notes the TODO audit read
      Then GTD shows that the conversations of "Paint the fence" wait because conflict
      And the conversations of "Paint the fence" are "active: Quote, Invoice"
      When the sync conflict on the note for "Paint the fence" is resolved in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Quote; archived: Invoice"
      And GTD shows nothing waiting for conversations

    Scenario: A note the resolved sync conflict leaves as GTD last read it stops holding the list
      Given Obsidian has an unresolved sync conflict on the note for "Paint the fence" just after the TODO audit reads it
      When someone changes the conversations in the note for "Paint the fence" to "active: Quote; archived: Invoice" in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then GTD shows that the conversations of "Paint the fence" wait because conflict
      When the sync conflict on the note for "Paint the fence" is resolved in Obsidian, keeping the note as GTD last read it
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Quote, Invoice"
      And GTD shows nothing waiting for conversations

    Scenario: A Project whose note has gone keeps its conversations and no note is created
      Given someone deletes the note for "Paint the fence" in Obsidian
      When I archive "Quote" in "Paint the fence"
      Then no note is created for it
      And the conversations of "Paint the fence" are "active: Invoice; archived: Quote"
      And GTD shows that Obsidian is not yet updated for the conversations of "Paint the fence" because note_missing

    Scenario: Conversations the section writer refuses wait until the note changes
      Given Obsidian's section writer refuses every save
      When I archive "Quote" in "Paint the fence"
      Then GTD shows that Obsidian is not yet updated for the conversations of "Paint the fence" because section_refused
      And the projection does not write the conversations of "Paint the fence"
      When Obsidian's section writer accepts saves again
      And someone adds the line "Call first" to the Notes section in the note for "Paint the fence" in Obsidian
      And GTD checks the Project notes the TODO audit read
      And the projection runs
      Then the note for "Paint the fence" has the conversations "active: Invoice; archived: Quote"
      And GTD shows nothing waiting for conversations

  @vault
  Rule: The note shows the newest archived conversations

    Background:
      Given a GTD catalog connected to a vault
      And the Active Project "Paint the fence" with a note and a companion folder
      And its note has the conversations "active: Quote, Invoice" and GTD has imported them
      And "Paint the fence" also has the archived conversations "Old 1..40", and the projection has written them

    Scenario: The note holds the newest 40 and the window moves as conversations are archived
      Then the note for "Paint the fence" has the conversations "active: Quote, Invoice; archived: Old 1..40"
      When I archive "Quote" in "Paint the fence"
      Then the note for "Paint the fence" has the conversations "active: Invoice; archived: Old 2..40, Quote"
      And the conversations of "Paint the fence" are "active: Invoice; archived: Old 1..40, Quote"
      When I archive "Invoice" in "Paint the fence"
      Then the note for "Paint the fence" has the conversations "archived: Old 3..40, Quote, Invoice"
      And the conversations of "Paint the fence" are "archived: Old 1..40, Quote, Invoice"
      And GTD shows nothing waiting for conversations
      And another projection pass writes nothing

    Scenario: A line removed from the note removes that conversation only, and an older one takes its place
      Given I archive "Quote" in "Paint the fence"
      When someone changes the conversations in the note for "Paint the fence" to "active: Invoice; archived: Old 2..19, Old 21..40, Quote" in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Invoice; archived: Old 1..19, Old 21..40, Quote"
      When the projection runs
      Then the note for "Paint the fence" has the conversations "active: Invoice; archived: Old 1..19, Old 21..40, Quote"
      And GTD shows nothing waiting for conversations

    Scenario: A line added to the note is taken in, and the note is written back as the newest 40
      When someone changes the conversations in the note for "Paint the fence" to "active: Quote, Invoice; archived: Old 1..40, Estimate" in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Quote, Invoice; archived: Old 1..40, Estimate"
      When the projection runs
      Then the note for "Paint the fence" has the conversations "active: Quote, Invoice; archived: Old 2..40, Estimate"
      And GTD shows nothing waiting for conversations

    Scenario: A take-in never removes a conversation the note did not show
      Given I archive "Quote" in "Paint the fence"
      When someone changes the conversations in the note for "Paint the fence" to "active: Invoice, Estimate; archived: Old 2..40, Quote" in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Invoice, Estimate; archived: Old 1..40, Quote"
      And GTD shows nothing waiting for conversations

    Scenario: Returning a conversation the note does not show adds it to Active and leaves Archived as it was
      Given I archive "Quote" in "Paint the fence"
      When I unsnooze "Old 1" in "Paint the fence"
      And the projection runs
      Then the note for "Paint the fence" has the conversations "active: Invoice, Old 1; archived: Old 2..40, Quote"
      And the conversations of "Paint the fence" are "active: Invoice, Old 1; archived: Old 2..40, Quote"
      And GTD shows nothing waiting for conversations

    Scenario: When 40 lines would pass the section's size limit, the note holds fewer and nothing is held
      Given "Paint the fence" also has 40 archived conversations with titles of 300 characters, and the projection has written them
      Then the note for "Paint the fence" shows only the newest archived conversations that fit in 15,000 characters, fewer than 40
      And GTD holds all 80 archived conversations of "Paint the fence"
      And GTD shows nothing waiting for conversations

    Scenario: A move of the window cut short between its two section saves is finished by the next pass
      Given Obsidian goes away after the next section save
      When I archive "Quote" in "Paint the fence"
      And GTD checks the Project notes the TODO audit read
      And the projection runs
      Then the note for "Paint the fence" has the conversations "active: Invoice; archived: Old 2..40, Quote"
      And the conversations of "Paint the fence" are "active: Invoice; archived: Old 1..40, Quote"
      And GTD shows nothing waiting for conversations

    Scenario: Returning a conversation the note shows, cut short between its two section saves, never lists it twice
      Given I archive "Quote" in "Paint the fence"
      And Obsidian goes away after the next section save
      When I unsnooze "Old 30" in "Paint the fence"
      And the projection runs
      Then the note for "Paint the fence" lists no conversation twice
      When the projection runs
      Then the note for "Paint the fence" has the conversations "active: Invoice, Old 30; archived: Old 1..29, Old 31..40, Quote"
      And GTD shows nothing waiting for conversations

    Scenario: A second edit made before an older conversation comes into view is taken in too
      Given I archive "Quote" in "Paint the fence"
      When someone changes the conversations in the note for "Paint the fence" to "active: Invoice; archived: Old 2..19, Old 21..40, Quote" in Obsidian
      And GTD checks the Project notes the TODO audit read
      And someone changes the conversations in the note for "Paint the fence" to "active: Invoice, Estimate; archived: Old 2..19, Old 21..40, Quote" in Obsidian
      And the projection runs
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Invoice, Estimate; archived: Old 1..19, Old 21..40, Quote"
      When the projection runs
      Then the note for "Paint the fence" has the conversations "active: Invoice, Estimate; archived: Old 1..19, Old 21..40, Quote"
      And GTD shows nothing waiting for conversations

    Scenario: A note that comes to show GTD's change, newest archived only, is GTD's own and not an edit
      Given Obsidian's section writer refuses every save
      When I archive "Quote" in "Paint the fence"
      And someone changes the conversations in the note for "Paint the fence" to "active: Invoice; archived: Old 2..40, Quote" in Obsidian
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "active: Invoice; archived: Old 1..40, Quote"
      And GTD shows nothing waiting for conversations
      And the journal records the conversation changes "archive"

    Scenario: A restart between a take-in and its write keeps the conversations the note did not show
      Given I archive "Quote" in "Paint the fence"
      When someone changes the conversations in the note for "Paint the fence" to "active: Invoice; archived: Old 3..40, Quote" in Obsidian
      And GTD checks the Project notes the TODO audit read
      And GTD restarts
      And the projection runs
      Then the conversations of "Paint the fence" are "active: Invoice; archived: Old 1, Old 3..40, Quote"
      And the note for "Paint the fence" has the conversations "active: Invoice; archived: Old 1, Old 3..40, Quote"
      And GTD shows nothing waiting for conversations

    Scenario: When both changed the Archived section, it is held and nothing is overwritten
      Given I archive "Quote" in "Paint the fence"
      When someone changes the conversations in the note for "Paint the fence" to "active: Invoice; archived: Old 2..19, Old 21..40, Quote" in Obsidian
      And I archive "Invoice" in "Paint the fence"
      And GTD checks the Project notes the TODO audit read
      Then the conversations of "Paint the fence" are "archived: Old 1..40, Quote, Invoice"
      And GTD shows that Obsidian is not yet updated for the conversations of "Paint the fence" because conversations_edited
      And the projection does not write the conversations of "Paint the fence"

  @installation
  Rule: In the installed plugin

    Scenario: The panel, the agent and Inbox Zero show the same conversations and change them, with Obsidian offline
      Given an installation whose Project "Paint the fence" has the conversations "active: Quote, Invoice"
      And Obsidian is not connected
      When an agent archives "Quote" in "Paint the fence"
      And Inbox Zero links "Receipt" to "Paint the fence"
      Then the panel, the agent and Inbox Zero show "active: Invoice, Receipt; archived: Quote" for "Paint the fence"
      And Inbox Zero's check of that link finds it linked

    Scenario: In the evening in Vancouver the panel snoozes until tomorrow in Vancouver and changes the date
      Given an installation at 6:30 pm on 2026-12-09 in Vancouver whose Project "Paint the fence" has the conversations "active: Quote, Invoice"
      When the panel snoozes "Invoice" in "Paint the fence" until 2026-12-09
      Then the panel is told the date is due
      When the panel snoozes "Invoice" in "Paint the fence" until 2026-12-10
      Then the panel is told it is snoozed
      When the panel snoozes "Invoice" in "Paint the fence" until 2026-12-11
      Then the panel is told it is snoozed
      Then the panel, the agent and Inbox Zero show "active: Quote; snoozed: Invoice until 2026-12-11" for "Paint the fence"

    Scenario: Opening the Project page returns due snoozed conversations to Active as one change, with Obsidian offline
      Given an installation whose Project "Paint the fence" has the conversations "active: Quote; snoozed: Invoice until 2026-12-01"
      And Obsidian is not connected
      When the Project page refreshes email for "Paint the fence"
      Then "Invoice" returned to Active
      And the panel, the agent and Inbox Zero show "active: Quote, Invoice" for "Paint the fence"

    Scenario: The TODO audit's read takes in an Obsidian edit and writes nothing
      Given an installation whose Project "Paint the fence" has the conversations "active: Quote, Invoice"
      When someone archives "Quote" in the note for "Paint the fence" in Obsidian
      And the scheduled pass has read every Project note
      Then the panel, the agent and Inbox Zero show "active: Invoice; archived: Quote" for "Paint the fence"
      And GTD wrote nothing to the vault
      And the log shows the conversation check with the time of the audit step

    Scenario: A held conversation list does not hold the TODO or Relationships of the same note
      Given an installation whose Project "Paint the fence" has the conversations "active: Quote, Invoice"
      And someone archives "Quote" in the note for "Paint the fence" in Obsidian
      When an agent archives "Invoice" in "Paint the fence"
      And an agent adds the Action "Oil the hinges" to "Paint the fence"
      And an agent gives "Alex Example" the role "Helper" on "Paint the fence"
      And Obsidian catches up
      Then the note for "Paint the fence" has the Action "Oil the hinges", the role "Helper" and the conversations as edited
      And catalog status shows the conversations of one Project not updated because conversations_edited

    Scenario Outline: An Area's mail markers come from GTD's conversations, with Obsidian offline
      Given an installation whose Project "Paint the fence" in the Area "Home" has the conversations "active: Quote, Invoice"
      And the mailbox reports <quote> for "Quote"
      And the mailbox reports <invoice> for "Invoice"
      And Obsidian is not connected
      Then the Area "Home" marks "Paint the fence" <marker>
      And the panel, the agent and Inbox Zero show "active: Quote, Invoice" for "Paint the fence"

      Examples:
        | quote             | invoice                | marker     |
        | 2 unread messages | no unread messages     | unread     |
        | no unread messages | no unread messages    | clear      |
        | no unread messages | that it is unavailable | incomplete |

    Scenario: A Project with 200 archived conversations is read whole everywhere, and its note shows the newest 40
      Given an installation whose Project "Paint the fence" in the Area "Home" has the conversations "active: Quote"
      When an agent adds 200 archived conversations to "Paint the fence"
      And Obsidian catches up
      Then the panel, Inbox Zero and the agent list all 200 archived conversations of "Paint the fence", newest first
      And Inbox Zero's check of "Old 1" in "Paint the fence" finds it linked
      And the Area "Home" marks "Paint the fence" clear
      And the note for "Paint the fence" shows the archived conversations "Old 161..200"

    Scenario: Active is full at 40 with the snoozed ones counted, and GTD says so
      Given an installation whose Project "Paint the fence" has the conversations "active: Mail 1..39; snoozed: Later until 2027-01-10"
      When an agent adds the conversation "One more" to "Paint the fence"
      Then the agent is told "Nothing changed: Active is full."
      And the panel, the agent and Inbox Zero show "active: Mail 1..39; snoozed: Later until 2027-01-10" for "Paint the fence"
