Feature: People and roles are saved in GTD, and People are shown from GTD's own copy
  A Person has an ID GTD gives them once and the path of their People note, which finds them. A role names a Project
  or Area, a Person and the role text. Each role change is one transaction. Obsidian is optional for People GTD knows.
  A person's profile (name, organisation, bio and photo) belongs to the People source. GTD keeps a copy of it and shows
  only that copy: a copy is not ownership, so a bio or photo is still saved to the source.

  Background:
    Given a GTD catalog with the top-level Areas "Home" and "Work"
    And the Project "Paint the fence" filed in "Home"
    And GTD knows the People "Alex Example" and "Sam Example"

  Scenario: List who is involved in a Project or Area, with their roles
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    And I give "Sam Example" the role "Owner" on the Area "Home"
    Then the Project "Paint the fence" lists "Alex Example" as "Painter"
    And the Area "Home" lists "Sam Example" as "Owner"

  Scenario: List everything a person is involved in, complete
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    And I give "Alex Example" the role "Advisor" on the Area "Work"
    Then "Alex Example" is involved in exactly the Project "Paint the fence" as "Painter" and the Area "Work" as "Advisor"

  Scenario: Give a person a role, change it, remove it
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    And I give "Alex Example" the role "Lead painter" on the Project "Paint the fence"
    Then the Project "Paint the fence" lists "Alex Example" as "Lead painter"
    When I remove "Alex Example" from the Project "Paint the fence"
    Then the Project "Paint the fence" lists nobody

  Scenario: Several role changes in one request apply together or not at all
    When one request gives "Alex Example" the role "Painter" and "Areas/Home.md" the role "Helper" on the Project "Paint the fence"
    Then I am told "Areas/Home.md" is outside the People folder
    And the Project "Paint the fence" lists nobody

  Scenario Outline: A role for a note that is not a People note is refused
    When I give "<note>" the role "Helper" on the Project "Paint the fence"
    Then I am told the role was refused because <reason>
    And the Project "Paint the fence" lists nobody

    Examples:
      | note                            | reason                     |
      | Areas/Home.md                   | it is outside People       |
      | People/Alex Example/Meeting.md  | it is outside People       |
      | People/Nobody.md                | the People note is missing |

  Scenario: A People note GTD has not seen becomes a Person when it is first given a role
    Given the People folder also has the note "People/Jo Example.md"
    When I give "People/Jo Example.md" the role "Neighbour" on the Area "Home"
    Then "Jo Example" is a Person found by the path "People/Jo Example.md"
    And the Area "Home" lists "Jo Example" as "Neighbour"

  Scenario: Renaming a Project or Area keeps its roles
    Given "Alex Example" has the role "Painter" on the Project "Paint the fence"
    And "Sam Example" has the role "Owner" on the Area "Home"
    When I rename "Paint the fence" to "Paint the back fence"
    And I rename the Area "Home" to "House"
    Then the Project "Paint the back fence" lists "Alex Example" as "Painter"
    And the Area "House" lists "Sam Example" as "Owner"

  Scenario: Repeating a request does nothing new; a different request with the same ID conflicts
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence" twice with the same request
    Then the journal records one role change
    When I reuse that request to give "Sam Example" the role "Owner" on the Project "Paint the fence"
    Then I am told the role request conflicts

  Scenario: Every change is journaled and survives a restart
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    And I give "Alex Example" the role "Lead painter" on the Project "Paint the fence"
    And I remove "Alex Example" from the Project "Paint the fence"
    Then the journal records each role change with its before and after values
    When GTD restarts
    Then the Project "Paint the fence" lists nobody
    And the journal records each role change with its before and after values

  @installation
  Scenario: A change is applied as soon as GTD has saved it, with Obsidian offline
    Given an installation that has imported its People and roles
    And Obsidian is not connected
    When an agent gives the known Person "Alex Example" the role "Painter" on the Project "Paint the fence"
    Then the agent is told the change was applied
    And the Project "Paint the fence" lists "Alex Example" as "Painter" in the panel and the tools
    And "Alex Example" is involved in the Project "Paint the fence" in the panel and the tools
    When an agent gives the unseen People note "People/Jo Example.md" a role on the Project "Paint the fence"
    Then the agent is told GTD needs Obsidian for that

  Scenario: The first fill copies every profile and writes nothing; a second start does not fill again
    Given the People note "Alex Example" has the bio "Paints fences." and a photo
    And the People note "Sam Example" has the organisation "Example Co"
    When GTD fills the People profiles
    Then "Alex Example" is shown with the bio "Paints fences." and a photo
    And "Sam Example" is shown with the organisation "Example Co" and no bio or photo
    And the directory lists "Alex Example" and "Sam Example (Example Co)"
    When GTD restarts and fills the People profiles
    Then no profile was read

  Scenario: A note that cannot be read makes the first fill wait; a photo that cannot be opened does not
    Given the People note "Alex Example" has a photo that cannot be opened
    And the People note "Sam Example" cannot be read
    When GTD fills the People profiles
    Then the fill waits because of note_unreadable and nothing is copied
    When the People note "Sam Example" can be read again
    And GTD fills the People profiles
    Then "Alex Example" is shown with the photo marked unavailable

  Scenario: People are shown the same with the People source unreachable, and a refresh then changes nothing
    Given the People note "Alex Example" has the bio "Paints fences." and a photo
    And GTD has copied the People profiles
    When the People source cannot be reached
    And a refresh runs that checks versions
    Then everyone is shown as before

  Scenario: A change made to a People note shows after the next version check, which re-reads only that note
    Given the People note "Alex Example" has the bio "Paints fences."
    And GTD has copied the People profiles
    When someone changes the bio of "Alex Example" to "Paints gates." in Obsidian
    And a refresh runs that does not check versions
    Then "Alex Example" is shown with the bio "Paints fences."
    When a refresh runs that checks versions
    Then "Alex Example" is shown with the bio "Paints gates."
    And only the profile of "Alex Example" was read again

  Scenario: A refresh over unchanged notes reads no profile and changes nothing
    Given GTD has copied the People profiles
    When a refresh runs that checks versions
    Then no profile was read
    And everyone is shown as before

  Scenario: A new People note appears after the next refresh
    Given GTD has copied the People profiles
    When someone adds the People note "Jo Example" with the bio "Neighbour." in Obsidian
    And a refresh runs that does not check versions
    Then "Jo Example" is shown with the bio "Neighbour."
    And the directory lists "Alex Example", "Jo Example" and "Sam Example"

  Scenario: A note renamed in Obsidian is followed by the refresh, and its copy stays with the person
    Given the People note "Alex Example" declares its Person ID and has the bio "Paints fences."
    And GTD has copied the People profiles
    When someone renames the People note "Alex Example" to "Alex Renamed" in Obsidian
    And a refresh runs that does not check versions
    Then the Person who was "Alex Example" is shown as "Alex Renamed" with the bio "Paints fences."

  Scenario: The contact reference follows the note: added, changed or removed
    Given GTD has copied the People profiles
    When someone sets the contact_id of "Alex Example" to "contact-1" in Obsidian
    And a refresh runs that does not check versions
    Then "Alex Example" stands for the contact "contact-1"
    When someone sets the contact_id of "Alex Example" to "contact-2" in Obsidian
    And a refresh runs that does not check versions
    Then "Alex Example" stands for the contact "contact-2"
    When someone removes the contact_id of "Alex Example" in Obsidian
    And a refresh runs that does not check versions
    Then "Alex Example" stands for no contact

  Scenario Outline: A saved <field> shows at once and after a restart, even when the note cannot be read straight after
    Given GTD has copied the People profiles
    When the People source confirms it saved a new <field> for "Alex Example", and the note <read> be read straight after
    Then "Alex Example" is shown with the new <field>
    When GTD restarts
    Then "Alex Example" is shown with the new <field>

    Examples:
      | field | read   |
      | bio   | can    |
      | bio   | cannot |
      | photo | can    |
      | photo | cannot |

  Scenario: A person whose note has gone keeps their copy
    Given the People note "Alex Example" has the bio "Paints fences."
    And GTD has copied the People profiles
    When someone deletes the People note "Alex Example" in Obsidian
    And a refresh runs that checks versions
    Then "Alex Example" is shown with the bio "Paints fences." and marked note_missing
    And the directory lists "Alex Example" and "Sam Example"

  Scenario: A photo that could not be opened is copied at the next version check once it opens
    Given the People note "Alex Example" has a photo that cannot be opened
    And GTD has copied the People profiles
    When the photo of "Alex Example" can be opened again
    And a refresh runs that checks versions
    Then "Alex Example" is shown with a photo

  Scenario: A note whose version cannot be checked on its own is read whole at the version check
    Given the People note "Alex Example" has the bio "Paints fences."
    And the version of the People note "Alex Example" cannot be checked on its own
    And GTD has copied the People profiles
    When someone changes the bio of "Alex Example" to "Paints gates." in Obsidian
    And a refresh that checks versions, run again, leaves no note unread
    Then "Alex Example" is shown with the bio "Paints gates."

  Scenario: A person whose two notes declare one ID has no note once both are deleted
    Given the People note "Alex Example" declares its Person ID and has the bio "Paints fences."
    And GTD has copied the People profiles
    When someone duplicates the People note "Alex Example" as "Alex Copy" in Obsidian
    And a refresh runs that does not check versions
    Then "Alex Example" is marked duplicate_note
    When someone deletes the People notes "Alex Example" and "Alex Copy" in Obsidian
    And a refresh runs that does not check versions
    Then "Alex Example" is shown with the bio "Paints fences." and marked note_missing

  Scenario: A refresh read still running when GTD saves a bio does not put the old bio back
    Given the People note "Alex Example" has the bio "Paints fences."
    And GTD has copied the People profiles
    When someone changes the bio of "Alex Example" to "Paints gates." in Obsidian
    And GTD saves the bio "Paints walls." for "Alex Example" while a refresh that checks versions is still reading their note
    Then "Alex Example" is shown with the bio "Paints walls."

  @installation
  Scenario: The panel and the tools show People the same with Obsidian offline
    Given an installation that has copied the profile of "Alex Example" with the bio "Paints fences."
    And action text that links "People/Alex Example"
    When Obsidian is not connected
    Then the directory, the person page, the photo and the people pills are the same in the panel and the tools
    And saving a photo for "Alex Example" is not confirmed and the person page is unchanged

  @installation
  Scenario: Before the first fill, People pages say the copy is waiting and why
    Given an installation whose People note "Alex Example" cannot be read
    Then the directory and the person page say GTD is waiting to copy People profiles because of note_unreadable
    When the People note "Alex Example" can be read again and the scheduled pass runs
    Then the directory lists "Alex Example" in the panel and the tools
