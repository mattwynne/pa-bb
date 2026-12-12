@installation
Feature: A Project note renamed in Obsidian renames the Project
  When the owner renames a Project's note in Obsidian, GTD renames the Project, so he can name things from either place.
  GTD follows the note by the ID it declares, so everything attached to the Project stays attached. A name another
  Project has gets a number, and GTD renames the note to match. GTD cannot see when a note was renamed, so when both
  sides renamed the Project, "later" is the order in which the changes reached GTD.

  Background:
    Given today is 11 December 2026
    And GTD keeps these Projects, each with its note, and their names come from the notes:
      | Project           | Status   | Areas  | Defer until |
      | Passport stuff    | Active   | Family |             |
      | Renew passport    | Done     | Family |             |
      | Plan the garden   | Active   | Garden |             |
      | Book summer camp  | Deferred | Family | 2027-03-01  |
      | Learn the ukulele | Someday  |        |             |

  Rule: The note's name is the Project's name

    Scenario: Renaming "Passport stuff" to "Renew both passports" renames the Project, and the note stays where he put it
      When the owner renames the note "Passport stuff" to "Renew both passports" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Renew both passports" in every list
      And its note is "Projects/Active/Renew both passports.md", as the owner left it
      And GTD logged taking in one rename, with no names

    Scenario: The renamed Project keeps its Actions, Area, defer date and linked thread
      Given "Book summer camp" has the Action "Compare the camps" and a linked thread
      When the owner renames the note "Book summer camp" to "Book the summer camps" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Book the summer camps" in every list
      And it has the Action "Compare the camps", the linked thread, the Area "Family" and is Deferred until 2027-03-01

    Scenario: Changing only the letter case renames the Project
      When the owner renames the note "Plan the garden" to "Plan the Garden" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Plan the Garden" in every list
      And its note is "Projects/Active/Plan the Garden.md", as the owner left it

    Scenario: Renames anywhere in a long list are each taken in at the next minute's look
      Given GTD keeps 40 more Projects, each with its note
      When the owner renames the note "Plan the garden" to "Plan the vegetable garden" in Obsidian
      And GTD looks once
      Then GTD calls the Project "Plan the vegetable garden" in every list
      When the owner renames the note "Learn the ukulele" to "Learn the banjo" in Obsidian
      And GTD looks once
      Then GTD calls the Project "Learn the banjo" in every list
      When the owner renames the note "Renew passport" to "Renewed the passport" in Obsidian
      And GTD looks once
      Then GTD calls the Project "Renewed the passport" in every list

    Scenario: A note GTD renamed itself is not taken back as a rename
      When an agent renames "Plan the garden" to "Plan the back garden"
      And GTD has looked at the note
      Then GTD calls the Project "Plan the back garden" in every list
      And its note is "Projects/Active/Plan the back garden.md"
      And GTD took no rename in

    Scenario: Looking again after a rename changes nothing
      Given the owner renamed the note "Passport stuff" to "Renew both passports" and GTD has looked at it
      When GTD has looked at the note
      Then nothing more was written to the vault
      And GTD took one rename in

  Rule: A renamed note's TODO edit is taken in once it has settled, while the rename is taken in at once

    Scenario: A note renamed while a line is cut from it is followed at once, and the line pasted back is the same Action
      Given "Book summer camp" has the Action "Compare the camps" and a linked thread
      When the owner cuts the line "Compare the camps" from the note "Book summer camp" in Obsidian
      And the owner renames the note "Book summer camp" to "Book the summer camps" in Obsidian
      And GTD looks a minute later
      Then GTD calls the Project "Book the summer camps" in every list
      And it still has the Action "Compare the camps", as it was
      When the owner pastes the line back into the note "Book the summer camps" in Obsidian
      And GTD looks a minute later
      And GTD looks a minute later
      Then it still has the Action "Compare the camps", as it was
      And the note "Book the summer camps" lists "Compare the camps"

  Rule: GTD's own change to a Project does not take in an edit he has not finished
    GTD writes a Project's defer date, Area, status folder and name to its note itself. The read after such a write takes
    in a changed TODO section only once it has settled, as every other read does. These scenarios pass on the build
    before plan 069 too: plan 068 made that read wait.

    Scenario: GTD defers a Project while a line is cut from its note, and the line pasted back is the same Action
      Given "Plan the garden" has the Action "Buy seeds" and a linked thread
      When the owner cuts the line "Buy seeds" from the note "Plan the garden" in Obsidian
      And an agent defers "Plan the garden" until 2027-04-01
      Then the note "Plan the garden" is in "Projects/Deferred"
      And it still has the Action "Buy seeds", as it was
      When the owner pastes the line back into the note "Plan the garden" in Obsidian
      And GTD looks a minute later
      And GTD looks a minute later
      Then it still has the Action "Buy seeds", as it was
      And the note "Plan the garden" lists "Buy seeds"

    Scenario: GTD renames a Project while he is half-way through a line, and the half line is not an action until his typing has stopped
      Given "Passport stuff" has the Action "Book the photos" and a linked thread
      When the owner types "Renew the pass" as a new line under TODO in the note "Passport stuff" in Obsidian
      And an agent renames "Passport stuff" to "Renew both passports"
      Then the note "Renew both passports" lists "Book the photos"
      And the Project's Actions are "Book the photos", the same Action as before
      When the owner finishes the line as "Renew the passports" in the note "Renew both passports" in Obsidian
      And GTD looks a minute later
      Then the Project's Actions are "Book the photos", the same Action as before
      When GTD looks a minute later
      Then the Project's Actions are "Book the photos", the same Action as before, and "Renew the passports", a new one

    Scenario: GTD moves a Project to Someday while he ticks a line, and the tick is Done once it settles
      Given "Plan the garden" has the Action "Buy seeds" and a linked thread
      When the owner ticks the line "Buy seeds" in the note "Plan the garden" in Obsidian
      And an agent moves "Plan the garden" to Someday
      Then the note "Plan the garden" is in "Projects/Someday"
      And "Buy seeds" is not yet Done in GTD, and is the same Action as before
      When GTD looks a minute later
      Then "Buy seeds" is Done in GTD, and is the same Action as before

    Scenario: GTD files a Project under another Area while its TODO section is untouched, and its Action is as it was
      Given "Plan the garden" has the Action "Buy seeds" and a linked thread
      When an agent files "Plan the garden" under "Family"
      And GTD looks a minute later
      And GTD looks a minute later
      Then the Project's Actions are "Buy seeds", the same Action as before
      And the note "Plan the garden" lists "Buy seeds"

  Rule: A Project's folder of supplementary notes follows its note

    Background:
      Given "Passport stuff" has a folder of supplementary notes

    Scenario: Renaming the note renames the folder beside it to match
      When the owner renames the note "Passport stuff" to "Renew both passports" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Renew both passports" in every list
      And its folder of supplementary notes is "Projects/Active/Renew both passports"

    Scenario Outline: Renaming only the folder changes nothing
      When the owner renames only the folder "Passport stuff" to "<folder>" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Passport stuff" in every list
      And the folder "Projects/Active/<folder>" is as the owner left it
      And nothing more was written to the vault
      And the out-of-step view shows nothing for "Passport stuff"

      Examples:
        | folder         |
        | Passport forms |
        | passport stuff |

    Scenario: A folder renamed to another name is no longer the Project's, and GTD's own rename leaves it alone
      Given the owner renamed only the folder "Passport stuff" to "Passport forms" and GTD has looked at it
      When an agent renames "Passport stuff" to "Renew passports"
      And GTD has looked at the note
      Then its note is "Projects/Active/Renew passports.md"
      And the folder "Projects/Active/Passport forms" is as the owner left it

    Scenario: Two notes trading a name each keep their own Project's folder
      When the owner renames the note "Passport stuff" to "Passport papers" in Obsidian
      And the owner renames the note "Plan the garden" to "Passport stuff" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Passport stuff 2" in every list
      And its note is "Projects/Active/Passport stuff 2.md"
      And the Project that was "Passport stuff" is called "Passport papers"
      And its folder of supplementary notes is "Projects/Active/Passport papers"

    Scenario: A note renamed and moved to Done in one go keeps the new name and is Done, with its folder beside it
      When the owner renames the note "Passport stuff" to "Renew both passports" and moves it to the Done folder in Obsidian
      And GTD has looked at the note twice, a minute apart
      Then GTD calls the Project "Renew both passports" in every list
      And "Renew both passports" is Done
      And its note is "Projects/Done/Renew both passports.md"
      And its folder of supplementary notes is "Projects/Done/Renew both passports"

  Rule: A name another Project already has gets a number, and Obsidian is brought into line

    Scenario: A name a Done Project has gets "2", the note and its folder are renamed to match, and the Done Project is untouched
      Given "Passport stuff" has a folder of supplementary notes
      When the owner renames the note "Passport stuff" to "Renew passport" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Renew passport 2" in every list
      And its note is "Projects/Active/Renew passport 2.md"
      And its folder of supplementary notes is "Projects/Active/Renew passport 2"
      And the Done Project "Renew passport" and its note are as they were
      And the out-of-step view shows nothing for "Renew passport 2"

    Scenario: With "Renew passport 2" taken, the next is "Renew passport 3"
      Given the owner renamed the note "Passport stuff" to "Renew passport" and GTD has looked at it
      When the owner renames the note "Plan the garden" to "Renew passport" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Renew passport 3" in every list
      And its note is "Projects/Active/Renew passport 3.md"

    Scenario: Names are compared without regard to letter case
      When the owner renames the note "Passport stuff" to "renew Passport" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "renew Passport 2" in every list

    Scenario: A name that already ends in a number gets one more
      Given an agent renamed "Plan the garden" to "Plan 2027"
      When the owner renames the note "Learn the ukulele" to "Plan 2027" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Plan 2027 2" in every list

    Scenario: The number goes on the Project just renamed, never on the older one, when the older one is Active too
      When the owner renames the note "Learn the ukulele" to "Plan the garden" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Plan the garden 2" in every list
      And its note is "Projects/Someday/Plan the garden 2.md"
      And the Active Project "Plan the garden" and its note are as they were

    Scenario: A name only another Project's earlier note had gets a number
      Given an agent renamed "Plan the garden" to "Plan the vegetable garden"
      When the owner renames the note "Passport stuff" to "Plan the garden" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Plan the garden 2" in every list

    Scenario: A Project's own earlier name gets no number
      Given an agent renamed "Plan the garden" to "Plan the vegetable garden"
      When the owner renames the note "Plan the vegetable garden" to "Plan the garden" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Plan the garden" in every list
      And its note is "Projects/Active/Plan the garden.md", as the owner left it

  Rule: When the note and GTD both rename the Project, the change that reached GTD later wins

    Scenario: A rename in GTD after the note was renamed stands in GTD and in the note, and the note's name is listed as replaced
      Given "Passport stuff" has a folder of supplementary notes
      When the owner renames the note "Passport stuff" to "Renew both passports" in Obsidian
      And before GTD looks at the note, an agent renames "Passport stuff" to "Renew passports"
      And GTD has looked at the note
      Then GTD calls the Project "Renew passports" in every list
      And its note is "Projects/Active/Renew passports.md"
      And its folder of supplementary notes is "Projects/Active/Renew passports"
      And GTD logged one dropped name, with no names
      And the out-of-step view lists the name "Renew both passports" as replaced today for "Renew passports", saying:
        """
        GTD renamed the project note from Renew both passports back to the project's name, because its own rename came later. To keep that name, rename the project to it in GTD.
        """

    Scenario: A note renamed after a rename in GTD that Obsidian could not yet make keeps the note's name in both
      Given Obsidian refuses to move notes
      And an agent renamed "Passport stuff" to "Renew passports"
      And GTD has looked at the note
      When the owner renames the note "Passport stuff" to "Renew both passports" in Obsidian
      And Obsidian moves notes again
      And GTD has looked at the note
      Then GTD calls the Project "Renew both passports" in every list
      And its note is "Projects/Active/Renew both passports.md", as the owner left it
      And the out-of-step view lists no replaced name for "Renew both passports"

    Scenario: A rename in GTD still waiting to be written when GTD started taking in renames is still written
      Given Obsidian refuses to move notes
      And an agent renamed "Passport stuff" to "Renew passports"
      And GTD has looked at the note
      And GTD started taking in renamed notes
      When Obsidian moves notes again
      And GTD has looked at the note
      Then GTD calls the Project "Renew passports" in every list
      And its note is "Projects/Active/Renew passports.md"
      And the out-of-step view shows nothing for "Renew passports"
      And the out-of-step view lists no replaced name for "Renew passports"

  Rule: A name that differed before GTD took in renames waits until one side renames

    Background:
      Given the note "Passport stuff" was already called "Passport things" when GTD started taking in renamed notes

    Scenario: The difference is shown, and neither side is renamed
      When GTD has looked at the note
      Then GTD calls the Project "Passport stuff" in every list
      And its note is "Projects/Active/Passport things.md"
      And the out-of-step view says of "Passport stuff":
        """
        The project note's name differed from the project's name in GTD before GTD took in renamed notes. GTD keeps its own name and leaves the note's name as it is until the note is renamed in Obsidian or the project is renamed in GTD.
        """
      And GTD logged one held name, with no names

    Scenario: Renaming the note afterwards renames the Project
      Given GTD has looked at the note
      When the owner renames the note "Passport things" to "Renew both passports" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Renew both passports" in every list
      And the out-of-step view shows nothing for "Renew both passports"

    Scenario: Renaming the Project in GTD afterwards renames the note
      Given GTD has looked at the note
      When an agent renames "Passport stuff" to "Renew passports"
      And GTD has looked at the note
      Then GTD calls the Project "Renew passports" in every list
      And its note is "Projects/Active/Renew passports.md"
      And the out-of-step view shows nothing for "Renew passports"

  Rule: A name GTD cannot give a Project leaves the Project as it is, and says what clears it

    Scenario: A note renamed to "Passport #2" keeps GTD's name until the note is renamed again
      When the owner renames the note "Passport stuff" to "Passport #2" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Passport stuff" in every list
      And its note is "Projects/Active/Passport #2.md", as the owner left it
      And the out-of-step view says of "Passport stuff":
        """
        The project note's name has a character GTD does not allow in a project name, such as # or [ ], or is too long once GTD adds a number. GTD keeps the project's name and leaves the note's name as it is until the note is renamed in Obsidian or the project is renamed in GTD.
        """
      When the owner renames the note "Passport #2" to "Second passport" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Second passport" in every list
      And the out-of-step view shows nothing for "Second passport"

  Rule: A copy of a note is not a rename

    Scenario: A duplicated note renames nothing, and deleting the copy leaves everything as it was
      When the owner duplicates the note "Passport stuff" as "Passport stuff 1" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Passport stuff" in every list
      And GTD took no rename in
      And the out-of-step view holds the actions of "Passport stuff" because two notes have its ID
      When the owner deletes the note "Passport stuff 1" in Obsidian
      And GTD has looked at the note
      Then GTD calls the Project "Passport stuff" in every list
      And its note is "Projects/Active/Passport stuff.md"
      And the out-of-step view shows nothing for "Passport stuff"
