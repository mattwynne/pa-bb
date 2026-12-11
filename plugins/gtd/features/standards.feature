Feature: An Area's Standard is GTD's
  GTD keeps each Area's Standard. A save is one transaction and shows at once, with Obsidian offline. The projection
  writes the Standard to the Area note's Standard section and nothing else. An edit made to that section in Obsidian is
  taken in while GTD's Standard has not changed since GTD last wrote or read it; when both changed, nothing is overwritten.

  Rule: Saving a Standard

    Background:
      Given a GTD catalog with the top-level Areas "Home" and "Work"
      And GTD has imported their Standards, which are empty

    Scenario: A saved Standard is shown at once and after a restart
      When I save the Standard "Keep the house tidy." for "Home"
      Then the Standard of "Home" is "Keep the house tidy."
      When GTD restarts
      Then the Standard of "Home" is "Keep the house tidy."
      And the journal records the Standard save once

    Scenario: A repeated save changes nothing and a reused request is refused
      When I save the Standard "Keep the house tidy." for "Home" twice with the same request
      Then the journal records the Standard save once
      When I reuse that request to save the Standard "Sweep daily." for "Home"
      Then I am told the request conflicts

    Scenario: A save against a Standard that changed since it was read is refused
      Given I have read the Standard of "Home"
      And the Standard of "Home" is then saved as "Keep the house tidy."
      When I save the Standard "Sweep daily." for "Home" from what I read
      Then I am told the Standard changed
      And the Standard of "Home" is "Keep the house tidy."

    Scenario Outline: GTD keeps only a Standard Obsidian can store in its section
      When I save the Standard "<draft>" for "Home"
      Then the save is <outcome>

      Examples:
        | draft                         | outcome         |
        | ### Daily\n\nSweep the porch. | applied         |
        | Sweep.\n\n## Notes            | invalid_section |
        | # Plans                       | invalid_section |
        | #### TODO                     | invalid_section |
        | ```\nSweep.                   | invalid_section |
        | <div>\n\nSweep.               | invalid_section |

    Scenario: An Area that is only a folder has no Standard
      Given the Area "Garden" that is only a folder
      Then "Garden" has no Standard and saving one is refused

  @vault
  Rule: The projection and the take-in

    Background:
      Given a GTD catalog connected to a vault
      And the Active Project "Paint the fence" with a note and a companion folder
      And GTD has imported the Areas, and "Home" has the Standard "Sweep weekly."

    Scenario: A saved Standard reaches the note's Standard section and nothing else
      When I save the Standard "Sweep daily." for "Home"
      Then the note for the Area "Home" has the Standard "Sweep daily." and is otherwise unchanged
      And GTD shows nothing waiting for Standards
      And another projection pass writes nothing

    Scenario: A child Area's note gets a Standard section on its first save
      Given the child Area "Garden" of "Home" with its note and no Standard section
      Then the Standard of "Garden" waits until GTD has read its note, and a save is refused until then
      When GTD checks the Area notes
      Then the Standard of "Garden" is ""
      When I save the Standard "Water before nine." for "Garden"
      Then the note for the Area "Home/Garden" has the Standard "Water before nine." and is otherwise unchanged

    Scenario: An Area whose note has gone keeps its Standard and no note is created
      Given someone deletes the note for the Area "Home" in Obsidian
      When I save the Standard "Sweep daily." for "Home"
      Then no note is created for it
      And the Standard of "Home" is "Sweep daily."
      And GTD shows that Obsidian is not yet updated for the Standard of "Home" because note_missing

    Scenario: An edit made in Obsidian is taken in once
      When someone changes the Standard of "Home" to "Sweep on Sundays." in Obsidian
      And GTD checks the Area notes
      And GTD checks the Area notes
      Then the Standard of "Home" is "Sweep on Sundays."
      And the journal records that GTD took in the Standard of "Home" once
      And nothing was written to the vault

    Scenario: When both changed, nothing is overwritten until they agree
      When someone changes the Standard of "Home" to "Sweep on Sundays." in Obsidian
      And I save the Standard "Sweep daily." for "Home"
      And GTD checks the Area notes
      Then the Standard of "Home" is "Sweep daily."
      And the note for the Area "Home" still has the Standard "Sweep on Sundays."
      And GTD shows that Obsidian is not yet updated for the Standard of "Home" because standard_edited
      And the projection does not try it again
      When someone changes the Standard of "Home" to "Sweep daily." in Obsidian
      And GTD checks the Area notes
      Then GTD shows nothing waiting for Standards
      And the Standard of "Home" is "Sweep daily."

    Scenario Outline: An edit in Obsidian that GTD could not deliver itself is not taken in
      When someone changes the Standard of "Home" to "<edit>" in Obsidian
      And GTD checks the Area notes
      Then the Standard of "Home" is "Sweep weekly."
      And GTD shows that the Standard of "Home" waits because standard_invalid
      And the journal records no Standard taken in
      And nothing was written to the vault

      Examples:
        | edit                     |
        | ```\nunclosed            |
        | ### Relationships        |
        | Sweep.\n\n#### TODO      |
        | <!-- unclosed comment    |

    Scenario: A Standard the section writer refuses waits until the note changes
      Given Obsidian's section writer refuses every save
      When I save the Standard "Sweep daily." for "Home"
      Then GTD shows that Obsidian is not yet updated for the Standard of "Home" because section_refused
      And the projection does not try it again
      When Obsidian's section writer accepts saves again
      And someone adds the Action "Oil the hinges" to the Area note "Home" in Obsidian
      And GTD checks the Area notes
      And the projection runs
      Then the note for the Area "Home" has the Standard "Sweep daily."
      And GTD shows nothing waiting for Standards

    Scenario: An Area note with an unresolved sync conflict holds its Standard once, and an edit is taken in once it is resolved
      When someone changes the Standard of "Home" to "Sweep on Sundays." in Obsidian
      And Obsidian has an unresolved sync conflict on "Areas/Home.md"
      And GTD checks the Area notes
      Then the Standard of "Home" is "Sweep weekly."
      And GTD shows that the Standard of "Home" waits because conflict
      And GTD's check of the Area notes held 1 note and found nothing unread
      When GTD checks the Area notes
      Then GTD's check of the Area notes held 0 notes and found nothing unread
      When the sync conflict on "Areas/Home.md" is resolved in Obsidian
      And GTD checks the Area notes
      Then the Standard of "Home" is "Sweep on Sundays."
      And GTD shows nothing waiting for Standards

    Scenario: A note the resolved sync conflict leaves as GTD last read it stops holding the Standard
      Given GTD checks the Area notes
      And Obsidian has an unresolved sync conflict on "Areas/Home.md"
      When GTD checks the Area notes
      Then GTD shows that the Standard of "Home" waits because conflict
      When the sync conflict on "Areas/Home.md" is resolved in Obsidian
      And GTD checks the Area notes
      Then GTD shows nothing waiting for Standards
      And the Standard of "Home" is "Sweep weekly."
      And nothing was written to the vault

    Scenario: A sync conflict resolved by removing the note stops holding the Standard
      Given Obsidian has an unresolved sync conflict on "Areas/Home.md"
      When GTD checks the Area notes
      Then GTD shows that the Standard of "Home" waits because conflict
      When the sync conflict on "Areas/Home.md" is resolved in Obsidian by removing the note
      And GTD checks the Area notes
      Then GTD shows nothing waiting for Standards
      And the Standard of "Home" is "Sweep weekly."

  @installation
  Rule: In the installed plugin

    Scenario: A Standard, a TODO change and a Relationships change for one Area all reach its note
      Given an installation whose Area "Home" has a Standard, an Action and a Relationships table
      When an agent saves the Standard "Sweep daily." for "Home"
      And an agent adds the Action "Oil the hinges" to the Area "Home"
      And an agent gives "Alex Example" the role "Helper" on the Area "Home"
      And Obsidian catches up
      Then the note "Areas/Home.md" has the Standard "Sweep daily.", the Action "Oil the hinges" and the role "Helper"
      And catalog status shows nothing waiting for Standards

    Scenario: A held Standard does not hold the TODO or Relationships of the same note
      Given an installation whose Area "Home" has a Standard, an Action and a Relationships table
      And someone changes the Standard in the note "Areas/Home.md" to "Sweep on Sundays." in Obsidian
      When an agent saves the Standard "Sweep daily." for "Home"
      And an agent adds the Action "Oil the hinges" to the Area "Home"
      And an agent gives "Alex Example" the role "Helper" on the Area "Home"
      And Obsidian catches up
      Then the note "Areas/Home.md" has the Standard "Sweep on Sundays.", the Action "Oil the hinges" and the role "Helper"
      And catalog status shows the Standard of one Area not updated because standard_edited
      When someone changes the Action "Review the Area" to "Review the whole Area" in the note "Areas/Home.md"
      And GTD checks Obsidian for changes
      Then the Area "Home" lists "Review the whole Area" in GTD

    Scenario: The panel and the agent read the same Standard, with Obsidian offline
      Given an installation whose Area "Home" has a Standard, an Action and a Relationships table
      And Obsidian is not connected
      Then the panel and the agent tool show the Standard "Sweep weekly." for "Home"

    Scenario: The agent's save follows the panel's rules
      Given an installation whose Area "Home" has a Standard, an Action and a Relationships table
      When an agent saves the Standard "Sweep daily." for "Home" from a version read before the panel saved "Sweep often."
      Then the agent is told the Standard changed, and the Standard is "Sweep often."
      When an agent saves the Standard "## TODO" for "Home"
      Then the agent is told the Standard cannot be saved
      When an agent repeats its last save with the same operation ID
      Then the agent gets the same outcome
      And no log entry contains the text of a Standard

    Scenario: The first start imports every Standard once and writes nothing
      Given an installation whose Area notes have Standards and whose nested note a Project is filed in has none
      When GTD starts on the new version
      Then every Standard is served from GTD and the nested note's Area has an empty one
      And nothing in the vault changed
      When GTD starts again
      Then no Standard import runs and the Standards are the same

    Scenario: An Area note a complete listing shows has gone is imported with an empty Standard
      Given an installation whose Area notes have Standards and whose nested note a Project is filed in has none
      And the note "Areas/Work.md" is deleted just before GTD reads its Standard
      When GTD starts on the new version
      Then the Standard import has finished and "Work" has an empty Standard

    Scenario Outline: An Area note GTD cannot read at the import makes the Standard import wait
      Given an installation whose Area notes have Standards and whose nested note a Project is filed in has none
      And the note "Areas/Work.md" <problem> just before GTD reads its Standard
      When GTD starts on the new version
      Then the Standard import waits with the category <category>, and the panel and the agent say so
      And GTD wrote nothing to the vault

      Examples:
        | problem                                                    | category    |
        | is deleted and the vault cannot be listed completely       | note_missing |
        | cannot be reached                                          | unavailable |
        | has an unresolved sync conflict                            | conflict    |

    Scenario: A Standard section GTD cannot read exactly makes the Standard import wait
      Given an installation whose Area notes have Standards and whose nested note a Project is filed in has none
      And the note "Areas/Work.md" has two Standard sections
      When GTD starts on the new version
      Then the Standard import waits with the category standard_unreadable, and the panel and the agent say so
      And nothing in the vault changed
      When the note "Areas/Work.md" has one Standard section again and GTD starts again
      Then every Standard is served from GTD and the nested note's Area has an empty one
