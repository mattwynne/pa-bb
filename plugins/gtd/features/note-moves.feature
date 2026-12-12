@installation
Feature: A Project note moved to another status folder in Obsidian changes the Project's status
  When the owner moves a Project's note into another status folder in Obsidian, the Project's status changes in GTD, so he
  can do a review by dragging notes around. The folder is the status. GTD follows the note by the ID it declares and
  changes the status through the same operations its own pages use. GTD cannot see when a note was moved, so when both
  sides changed the status, "later" is the order in which the changes reached GTD.

  Background:
    Given today is 11 December 2026
    And GTD keeps these Projects, each with its note in the folder for its status:
      | Project           | Status   | Areas  | Defer until |
      | Paint the fence   | Active   | Home   |             |
      | Book summer camp  | Deferred | Family | 2027-03-01  |
      | Renew passport    | Done     | Family |             |
      | Learn the ukulele | Someday  |        |             |
      | Fix the fence     | Active   | Home   |             |

  Rule: The folder is the status

    Scenario: Dragging "Paint the fence" from Active to Someday makes it Someday, and its Actions leave Next Actions
      Given "Paint the fence" has the Action "Buy paint"
      When the owner moves the note "Paint the fence" to the Someday folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Someday
      And "Buy paint" is not among the Next Actions
      And its note is "Projects/Someday/Paint the fence.md", as the owner left it
      And GTD logged taking in one move, with no names

    Scenario: Made Someday in GTD, then dragged back to Active, "Paint the fence" is Active
      Given an agent marked "Paint the fence" Someday
      When the owner moves the note "Paint the fence" to the Active folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Active
      And its note is "Projects/Active/Paint the fence.md", as the owner left it
      And the out-of-step view shows nothing for "Paint the fence"

    Scenario Outline: A note moved from <from> to <to> makes the Project <status>
      When the owner moves the note "<project>" to the <to> folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "<project>" is <status>
      And its note is in the "<to>" folder

      Examples:
        | project           | from     | to       | status                    |
        | Paint the fence   | Active   | Someday  | Someday                   |
        | Paint the fence   | Active   | Deferred | Deferred until 2026-12-12 |
        | Paint the fence   | Active   | Done     | Done                      |
        | Book summer camp  | Deferred | Active   | Active                    |
        | Book summer camp  | Deferred | Someday  | Someday                   |
        | Book summer camp  | Deferred | Done     | Done                      |
        | Renew passport    | Done     | Active   | Active                    |
        | Renew passport    | Done     | Deferred | Deferred until 2026-12-12 |
        | Renew passport    | Done     | Someday  | Someday                   |
        | Learn the ukulele | Someday  | Active   | Active                    |
        | Learn the ukulele | Someday  | Deferred | Deferred until 2026-12-12 |
        | Learn the ukulele | Someday  | Done     | Done                      |

    Scenario: A note moved straight into the Projects folder makes the Project Active
      When the owner moves the note "Learn the ukulele" into "Projects" in Obsidian
      And GTD has looked at the note
      Then "Learn the ukulele" is Active
      And its note is "Projects/Learn the ukulele.md", as the owner left it

    Scenario: A note GTD moved itself is not taken back as a move
      When an agent moves "Paint the fence" to Someday
      And GTD has looked at the note
      Then "Paint the fence" is Someday
      And its note is "Projects/Someday/Paint the fence.md"
      And GTD took no move in

    Scenario: Renaming the note and moving it in one go takes both in
      When the owner renames the note "Paint the fence" to "Paint the back fence" and moves it to the Someday folder in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Paint the back fence" in every list
      And "Paint the back fence" is Someday
      And its note is "Projects/Someday/Paint the back fence.md", as the owner left it

    Scenario: Looking again after a move changes nothing
      Given the owner moved the note "Paint the fence" to the Someday folder and GTD has looked at it
      When GTD has looked at the note twice, a minute apart
      Then nothing more was written to the vault
      And GTD took one move in

  Rule: A note moved out of Deferred takes the Project out of Deferred now, and its defer date comes off the note

    Scenario: Dragging "Book summer camp" from Deferred to Active makes it Active today, and 2027-03-01 comes off the note
      When the owner moves the note "Book summer camp" to the Active folder in Obsidian
      And GTD has looked at the note
      Then "Book summer camp" is Active
      And its note is in the "Active" folder with no defer date

    Scenario: Dragging "Book summer camp" to Someday makes it Someday, and the date comes off the note
      When the owner moves the note "Book summer camp" to the Someday folder in Obsidian
      And GTD has looked at the note
      Then "Book summer camp" is Someday
      And its note is in the "Someday" folder with no defer date

    Scenario: Deferred in GTD, then dragged back to Active, "Paint the fence" is Active now and the date comes off the note
      Given an agent defers "Paint the fence" until 2027-01-15
      And its note is in the "Deferred" folder
      When the owner moves the note "Paint the fence" to the Active folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Active
      And its note is in the "Active" folder with no defer date

  Rule: A note moved out of Done reopens the Project

    Scenario: Dragging "Renew passport" from Done back to Active reopens it, as Reopen does
      When the owner moves the note "Renew passport" to the Active folder in Obsidian
      And GTD has looked at the note
      Then "Renew passport" is Active
      And GTD reopened it as the page's Reopen does

    Scenario: Marked Done in GTD, then dragged back to Active, "Paint the fence" is reopened
      Given an agent marked "Paint the fence" Done
      When the owner moves the note "Paint the fence" to the Active folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Active
      And GTD reopened it as the page's Reopen does

  Rule: A note moved into Done marks the Project Done, as the Done button does

    Background:
      Given "Paint the fence" has a linked thread "Fence quotes"

    Scenario: Dragging "Paint the fence" into Done marks it Done and archives its linked thread
      When the owner moves the note "Paint the fence" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Done
      And the thread "Fence quotes" is archived

    Scenario: The first look only notices the move, and a look a minute later marks it Done
      When the owner moves the note "Paint the fence" to the Done folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Active
      And its note is "Projects/Done/Paint the fence.md", as the owner left it
      And the thread "Fence quotes" is open
      And the out-of-step view shows nothing for "Paint the fence"
      When a minute later GTD has looked at the note again
      Then "Paint the fence" is Done
      And the thread "Fence quotes" is archived

    Scenario: Nothing is archived on the first look after GTD is reloaded, then every linked thread is, running ones included
      Given "Paint the fence" has a linked thread "Paint colours" with a turn running
      When the owner moves the note "Paint the fence" to the Done folder in Obsidian
      And GTD has looked at the note
      And GTD is reloaded
      And a minute later GTD has looked at the note again
      Then "Paint the fence" is Active
      And the thread "Fence quotes" is open
      And the thread "Paint colours" is open
      When a minute later GTD has looked at the note again
      Then "Paint the fence" is Done
      And the thread "Fence quotes" is archived
      And the thread "Paint colours" is archived

    Scenario: Fix the fence, with one linked thread still working and one idle, dragged from Active to Done, is Done and both threads are archived, as the Done button does
      Given "Fix the fence" has a linked thread "Post prices" with a turn running
      And "Fix the fence" has a linked thread "Gate hinges"
      When the owner moves the note "Fix the fence" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Fix the fence" is Done
      And the thread "Post prices" is archived
      And the thread "Gate hinges" is archived
      And GTD asked BB to archive "Gate hinges" and "Post prices", once each
      And the thread "Fence quotes" is open

    Scenario: A note dragged into Done whose linked threads are all still working archives every one of them
      Given "Fix the fence" has a linked thread "Post prices" with a turn running
      And "Fix the fence" has a linked thread "Gate hinges" with a turn running
      When the owner moves the note "Fix the fence" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Fix the fence" is Done
      And the thread "Post prices" is archived
      And the thread "Gate hinges" is archived

    Scenario: A thread no longer linked to the Project is left open
      Given the thread "Fence quotes" is no longer linked to "Paint the fence"
      When the owner moves the note "Paint the fence" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Done
      And the thread "Fence quotes" is open

    Scenario: Dragging a note into Done when GTD already has the Project Done archives nothing more
      Given Obsidian refuses to move notes
      And an agent marked "Paint the fence" Done
      And "Paint the fence" has a linked thread "Paint colours" with a turn running
      When the owner moves the note "Paint the fence" to the Done folder in Obsidian
      And Obsidian moves notes again
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Done
      And the thread "Paint colours" is open
      And GTD took no move in

  Rule: A note moved into Deferred with no date defers the Project until tomorrow

    Scenario: On 11 December, "Paint the fence" dragged into Deferred with no date is Deferred until 12 December, and wakes on the 12th
      When the owner moves the note "Paint the fence" to the Deferred folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Deferred until 2026-12-12
      And its note says 2026-12-12
      When it is 12 December 2026
      Then "Paint the fence" is Active
      And its note is in the "Active" folder with no defer date

    Scenario: A note with 2027-03-01 in it is Deferred until 2027-03-01
      When the owner types the defer date "2027-03-01" into the note "Learn the ukulele" and moves it to the Deferred folder in Obsidian
      And GTD has looked at the note
      Then "Learn the ukulele" is Deferred until 2027-03-01
      And its note says 2027-03-01
      And the out-of-step view shows nothing for "Learn the ukulele"

    Scenario Outline: A note with <kind> in it is Deferred until tomorrow, and GTD writes tomorrow's date
      When the owner types the defer date "<date>" into the note "Learn the ukulele" and moves it to the Deferred folder in Obsidian
      And GTD has looked at the note
      Then "Learn the ukulele" is Deferred until 2026-12-12
      And its note says 2026-12-12
      And the out-of-step view shows nothing for "Learn the ukulele"

      Examples:
        | kind                        | date        |
        | a date GTD cannot read      | next spring |
        | today's date                | 2026-12-11  |
        | a date that has passed      | 2026-11-30  |

  Rule: A Project's folder of supplementary notes follows its note

    Background:
      Given "Paint the fence" has a folder of supplementary notes

    Scenario: Dragging only the note to Someday leaves its folder behind, and GTD moves the folder beside it
      When the owner moves the note "Paint the fence" to the Someday folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Someday
      And its folder of supplementary notes is "Projects/Someday/Paint the fence"

    Scenario: A folder of the owner's already beside the note's new place is never merged into
      Given the owner keeps a folder "Projects/Someday/Paint the fence" of his own
      When the owner moves the note "Paint the fence" to the Someday folder in Obsidian
      And GTD has looked at the note, which it holds
      Then "Paint the fence" is Someday
      And its folder of supplementary notes is "Projects/Active/Paint the fence"
      And the folder "Projects/Someday/Paint the fence" holds only the owner's own notes
      And the out-of-step view says of "Paint the fence":
        """
        Another note or folder in Obsidian already has the name GTD would give the project note. GTD leaves the note where it is until that name is free.
        """

  Rule: A folder of the owner's own inside the Projects folder is ignored

    Background:
      Given the owner keeps a folder "Projects/Work stuff" of his own

    Scenario: Dragging "Paint the fence" into "Work stuff" leaves it there and Active, with nothing shown
      When the owner moves the note "Paint the fence" into "Projects/Work stuff" in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Active
      And its note is "Projects/Work stuff/Paint the fence.md", as the owner left it
      And the out-of-step view shows nothing for "Paint the fence"
      And the catalog check reports nothing for "Paint the fence"

    # A note whose properties cannot be read has no readable ID: GTD matches it to its Project only by the path GTD
    # recorded for that Project, from the whole listing (Plan 071).
    Scenario: A note in "Work stuff" whose properties Obsidian cannot read is held in words that say so
      Given the owner moved the note "Paint the fence" into "Projects/Work stuff" and GTD has looked at it
      When the owner types the Area into "Paint the fence"'s note source as a bare link, [[Home]], without quotes
      And GTD has looked at the note twice, a minute apart, which it holds
      Then the out-of-step view says of "Paint the fence":
        """
        Obsidian cannot read the properties at the top of the project note. Open the note in Obsidian and correct them; GTD leaves the note alone until they can be read, then takes it in again.
        """

    Scenario: A note in "Work stuff" that Obsidian cannot read and that is no Project's gets no words and becomes nothing
      When the owner adds a note "Projects/Work stuff/Stray idea.md" whose properties Obsidian cannot read
      And GTD has looked at the note twice, a minute apart
      Then nothing in the out-of-step view says a note's properties cannot be read
      And GTD keeps the same Projects as before

    Scenario: Its folder of supplementary notes follows it into "Work stuff"
      Given "Paint the fence" has a folder of supplementary notes
      When the owner moves the note "Paint the fence" into "Projects/Work stuff" in Obsidian
      And GTD has looked at the note
      Then its folder of supplementary notes is "Projects/Work stuff/Paint the fence"

    Scenario: A rename of the note in "Work stuff" is still taken in
      Given the owner moved the note "Paint the fence" into "Projects/Work stuff" and GTD has looked at it
      When the owner renames the note "Paint the fence" to "Paint the back fence" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Paint the back fence" in every list
      And its note is "Projects/Work stuff/Paint the back fence.md", as the owner left it

    Scenario: An Area typed into the note in "Work stuff" is still taken in
      Given the owner moved the note "Paint the fence" into "Projects/Work stuff" and GTD has looked at it
      When the owner changes the Area in "Paint the fence"'s note to "[[Family]]"
      And GTD has looked at the note
      Then "Paint the fence" is filed under "Family"
      And its note is "Projects/Work stuff/Paint the fence.md"

    Scenario: Marking it Someday in GTD afterwards moves the note to the Someday folder
      Given the owner moved the note "Paint the fence" into "Projects/Work stuff" and GTD has looked at it
      When an agent moves "Paint the fence" to Someday
      And GTD has looked at the note
      Then its note is "Projects/Someday/Paint the fence.md"

    Scenario: A status folder renamed to a name that is not a status is the owner's own folder, and nothing changes
      When the owner renames the folder "Projects/Someday" to "Projects/Maybe one day" in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Learn the ukulele" is Someday
      And its note is "Projects/Maybe one day/Learn the ukulele.md"
      And the out-of-step view shows nothing for "Learn the ukulele"

    Scenario: His folder renamed to "Completed", a name for Done, marks nothing Done, and says why
      Given the owner moved the note "Paint the fence" into "Projects/Work stuff" and GTD has looked at it
      And "Paint the fence" has a linked thread "Fence quotes"
      When the owner renames the folder "Projects/Work stuff" to "Projects/Completed" in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Active
      And its note is "Projects/Completed/Paint the fence.md"
      And the thread "Fence quotes" is open
      And the out-of-step view says of "Paint the fence":
        """
        The folder the project note is in was renamed in Obsidian, so GTD did not take it as a move and changed no status. GTD leaves the note where it is until the folder is renamed back, the note is moved to a status folder, or the project's status is changed in GTD.
        """
      And GTD logged one held move, with no names
      When the owner renames the folder "Projects/Completed" to "Projects/Work stuff" in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Active
      And the out-of-step view shows nothing for "Paint the fence"

    Scenario: Held because its folder could not follow, then his folder renamed to "Completed", it marks nothing Done
      Given "Paint the fence" has a folder of supplementary notes
      And "Paint the fence" has a linked thread "Fence quotes"
      And the owner keeps a folder "Projects/Work stuff/Paint the fence" of his own
      When the owner moves the note "Paint the fence" into "Projects/Work stuff" in Obsidian
      And GTD has looked at the note, which it holds
      And the owner renames the folder "Projects/Work stuff" to "Projects/Completed" in Obsidian
      And GTD has looked at the note twice, a minute apart, which it holds
      Then "Paint the fence" is Active
      And the thread "Fence quotes" is open

    Scenario: A note dragged into another Project's folder of supplementary notes is shown as missing, as before
      Given "Learn the ukulele" has a folder of supplementary notes
      When the owner moves the note "Paint the fence" into "Projects/Someday/Learn the ukulele" in Obsidian
      And GTD has looked at the note, which it holds
      Then "Paint the fence" is Active
      And its note is "Projects/Someday/Learn the ukulele/Paint the fence.md", as the owner left it
      And the out-of-step view says the note of "Paint the fence" is missing

  Rule: When the note and GTD both change the status, the change that reached GTD later wins

    Scenario: Dragged to Someday, then marked Done in GTD before GTD looked: Done stands in both, and the move is listed as replaced
      When the owner moves the note "Paint the fence" to the Someday folder in Obsidian
      And before GTD looks at the note, an agent marks "Paint the fence" Done
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Done
      And its note is "Projects/Done/Paint the fence.md"
      And GTD logged one dropped move, with no names
      And the out-of-step view lists the status "Someday" as replaced today for "Paint the fence", saying:
        """
        GTD moved the project note out of the Someday folder, because its own change to the project's status came later. To make the project Someday, change its status in GTD or move the note to the Someday folder again.
        """
      When the owner moves the note "Paint the fence" to the Someday folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Someday
      And the out-of-step view lists no replaced edit for "Paint the fence"

    Scenario: Dragged to Done, then marked Someday in GTD before GTD looked: moving the note to Done again marks it Done, with its thread archived
      Given "Paint the fence" has a linked thread "Fence quotes"
      When the owner moves the note "Paint the fence" to the Done folder in Obsidian
      And before GTD looks at the note, an agent marks "Paint the fence" Someday
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Someday
      And its note is "Projects/Someday/Paint the fence.md"
      And the thread "Fence quotes" is open
      And the out-of-step view lists the status "Done" as replaced today for "Paint the fence", saying:
        """
        GTD moved the project note out of the Done folder, because its own change to the project's status came later. To make the project Done, change its status in GTD or move the note to the Done folder again.
        """
      When the owner moves the note "Paint the fence" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Done
      And the thread "Fence quotes" is archived
      And the out-of-step view lists no replaced edit for "Paint the fence"

    Scenario: Marked Done in GTD and moved there, then dragged to Someday: Someday stands
      Given an agent marked "Paint the fence" Done
      When the owner moves the note "Paint the fence" to the Someday folder in Obsidian
      And GTD has looked at the note
      Then "Paint the fence" is Someday
      And its note is "Projects/Someday/Paint the fence.md", as the owner left it
      And the out-of-step view lists no replaced edit for "Paint the fence"

  Rule: A copy of a note is not a move

    Scenario: Two notes with "Paint the fence"'s ID, in Active and Done, change no status
      Given "Paint the fence" has a linked thread "Fence quotes"
      When the owner copies the note "Paint the fence" into the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Paint the fence" is Active
      And the thread "Fence quotes" is open
      And the out-of-step view holds the actions of "Paint the fence" because two notes have its ID

  Rule: A note found in Done again after the Project was reopened is a move into Done like any other
    It is marked Done after two looks a minute apart, and its linked threads are archived as the Done button does. While
    GTD's own move of the note out of Done has not landed, the note in Done is GTD's later change not yet written, and
    GTD's change wins. Two notes with the Project's ID are not a move.

    Background:
      Given "Renew passport" has a linked thread "Passport photos"

    Scenario: Reopened in GTD, then found in the Done folder again, "Renew passport" is Done and its thread is archived
      Given an agent marks "Renew passport" Active
      When the owner moves the note "Renew passport" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Renew passport" is Done
      And its note is "Projects/Done/Renew passport.md", as the owner left it
      And the thread "Passport photos" is archived
      And the out-of-step view shows nothing for "Renew passport"

    Scenario: Dragged out of Done and back again, "Renew passport" is Done and its thread is archived
      When the owner moves the note "Renew passport" to the Active folder in Obsidian
      And GTD has looked at the note
      Then "Renew passport" is Active
      When the owner moves the note "Renew passport" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Renew passport" is Done
      And the thread "Passport photos" is archived

    Scenario: Reopened in GTD and dragged out of Done before GTD moved it, then found in Done again, "Renew passport" is Done
      Given Obsidian refuses to move notes
      And an agent marks "Renew passport" Active
      When the owner moves the note "Renew passport" to the Active folder in Obsidian
      And Obsidian moves notes again
      And GTD has looked at the note
      And the owner moves the note "Renew passport" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Renew passport" is Done
      And the thread "Passport photos" is archived

    Scenario: Reopened in GTD, dragged to Someday, then dragged to Done, "Renew passport" is Done and its thread is archived
      Given an agent marks "Renew passport" Active
      When the owner moves the note "Renew passport" to the Someday folder in Obsidian
      And GTD has looked at the note
      Then "Renew passport" is Someday
      When the owner moves the note "Renew passport" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Renew passport" is Done
      And the thread "Passport photos" is archived
      And the out-of-step view shows nothing for "Renew passport"

    Scenario: Reopened in GTD while its move of the note out of Done has not landed, "Renew passport" stays open across two looks and a reload
      Given Obsidian refuses to move notes
      And an agent marks "Renew passport" Active
      When GTD has looked at the note twice, a minute apart
      And GTD is reloaded
      And a minute later GTD has looked at the note again
      And a minute later GTD has looked at the note again
      Then "Renew passport" is Active
      And the thread "Passport photos" is open
      And GTD took no move in
      When Obsidian moves notes again
      And GTD has looked at the note
      Then "Renew passport" is Active
      And its note is "Projects/Active/Renew passport.md"
      And the thread "Passport photos" is open

    Scenario: Reopened in GTD, with its note in both the Active and the Done folder, "Renew passport" stays open
      Given an agent marks "Renew passport" Active
      When the owner copies the note "Renew passport" into the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Renew passport" is Active
      And the thread "Passport photos" is open
      And the out-of-step view holds the actions of "Renew passport" because two notes have its ID

    Scenario: Held by an earlier build as back in Done after a reopen, "Renew passport" is let go when GTD starts, and marked Done a minute after its first look
      Given an agent marks "Renew passport" Active
      And the owner moved the note "Renew passport" to the Done folder, and an earlier build held it as back in Done after a reopen
      When GTD is reloaded
      And GTD has looked at the note
      Then "Renew passport" is Active
      And the thread "Passport photos" is open
      And the out-of-step view shows nothing for "Renew passport"
      When a minute later GTD has looked at the note again
      Then "Renew passport" is Done
      And the thread "Passport photos" is archived
      And the out-of-step view shows nothing for "Renew passport"

  Rule: A note in another folder than its status before GTD took in moves waits until one side changes it

    Scenario: "Renew passport", Done with a thread still open when GTD started taking in moves, is left alone
      Given "Renew passport" has a linked thread "Passport photos"
      And GTD started taking in moved notes
      When GTD has looked at the note twice, a minute apart
      Then "Renew passport" is Done
      And the thread "Passport photos" is open
      And nothing more was written to the vault

    Scenario: A difference is shown, and neither side changes
      Given the note "Learn the ukulele" was already in the Active folder when GTD started taking in moved notes
      When GTD has looked at the note twice, a minute apart
      Then "Learn the ukulele" is Someday
      And its note is "Projects/Active/Learn the ukulele.md"
      And the out-of-step view says of "Learn the ukulele":
        """
        The project note was in a different folder from the project's status before GTD took in notes moved in Obsidian. GTD keeps the project's status and leaves the note where it is until the note is moved again in Obsidian or the project's status is changed in GTD.
        """
      And GTD logged one held move, with no names

    Scenario: Moving that note again afterwards is taken in
      Given the note "Learn the ukulele" was already in the Active folder when GTD started taking in moved notes
      And GTD has looked at the note
      When the owner moves the note "Learn the ukulele" to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then "Learn the ukulele" is Done
      And the out-of-step view shows nothing for "Learn the ukulele"

    Scenario: Changing the status in GTD afterwards moves the note
      Given the note "Learn the ukulele" was already in the Active folder when GTD started taking in moved notes
      And GTD has looked at the note
      When an agent marks "Learn the ukulele" Done
      And GTD has looked at the note
      Then its note is "Projects/Done/Learn the ukulele.md"
      And the out-of-step view shows nothing for "Learn the ukulele"
