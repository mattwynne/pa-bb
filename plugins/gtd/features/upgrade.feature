Feature: An existing installation upgrades itself
  The first start of the new version imports the Project catalog once, completely or not at all.

  Scenario: The first start imports everything
    Given an installation whose Projects live in Obsidian, in every status
    When GTD starts on the new version
    Then every Project is served from GTD with its previous ID, status, deferral date, Areas, Actions and linked threads
    And the first projection makes the folders "Areas/Work" and "Areas/Home" and changes nothing else in the vault but each People note's ID

  Scenario: The import happens once
    Given an installation that has already imported
    When GTD starts again
    Then no import runs and later GTD changes are kept

  Scenario: An import that cannot complete waits and tries again at the next start
    Given the vault cannot be read completely
    When GTD starts on the new version
    Then GTD shows no Projects and says the import is waiting and why
    And the vault is unchanged
    When the vault can be read completely and GTD starts again
    Then every Project is served from GTD

  Scenario: An interrupted import starts cleanly next time
    Given GTD stopped during the import
    When GTD starts again
    Then the import runs to completion with no partial catalog

  Scenario: An imported Project keeps its note-backed sections
    Given an installation that has already imported
    When I open the imported Project "Paint the fence"
    Then it shows its relationships and correspondence
    And it can be opened in Obsidian

  Scenario: The upgrade waits for Projects it cannot import exactly
    Given an installation with notes GTD cannot import without changing them
    When I check the catalog before the upgrade
    Then it lists each such Project with its reason, and the Project whose Areas it cannot read as information, and changes nothing
    When GTD starts on the new version
    Then the import waits listing the same Projects and nothing in the vault changes

  Scenario: An agent assigns a Project's Areas
    Given an installation that has already imported
    When an agent assigns "Fix the gate" to only "Areas/Work.md"
    Then "Fix the gate" belongs to only "Areas/Work.md"

  Scenario: A Project created at a requested note path can be found by that path
    Given an installation that has already imported
    When an agent creates the Project note "Projects/Active/Build a shed.md"
    Then that path refers to the new Project
    And after it is renamed, another Project note at that path is refused

  Scenario: Areas GTD cannot read are left as they are until assigned in GTD
    Given an installation where "Fix the gate" declares an Area GTD cannot find
    When GTD starts on the new version
    Then everything is imported and "Fix the gate" is listed with no Areas
    And the catalog check lists "Fix the gate" as information and nothing else
    When "Fix the gate" is renamed to "Fix the side gate" in GTD
    Then its note keeps its Area declaration
    When "Fix the side gate" is assigned to "Areas/Home.md" in GTD
    Then its note links to "Areas/Home.md"

  Scenario: An unfinished legacy move is history
    Given an installation with an unsettled legacy move of "Paint the fence" from "Projects/Paint the old fence.md"
    And an unsettled legacy move to "Paint the fence" from the current path of "Fix the gate"
    When GTD starts on the new version
    Then everything is imported
    And "Projects/Paint the old fence.md" refers to "Paint the fence"
    And one earlier path was skipped because it refers to another Project

  Scenario: A note separated from its companion folder waits
    Given an installation where the companion folder of "Paint the fence" is in the Done folder
    When GTD starts on the new version
    Then the import waits because "Paint the fence" has a note_layout problem

  Scenario: A Project note with a change Obsidian has still to save waits
    Given an installation where Obsidian is still saving a change to "Paint the fence"
    When GTD starts on the new version
    Then the import waits because "Paint the fence" has a pending_change problem

  Scenario: An import that waited for Obsidian completes once Obsidian is ready
    Given the vault cannot be read completely
    And GTD starts on the new version
    When the vault can be read completely again
    Then the import completes without another restart

  Scenario: The first start gives every Area an ID and keeps its Actions
    Given an installation whose Areas are notes with and without an id, a folder, and a nested note a Project is filed in
    When GTD starts on the new version
    Then every Area is served from GTD with an Area ID, the nested note as a child of its Area, and each Area's Actions
    And Projects are filed by Area ID
    And the first projection makes only the landing note "Areas/Hobbies.md", with 0 Actions, the folders "Areas/Work" and "Areas/Home/Garden", and each People note's ID

  Scenario: An Area whose Actions GTD held keeps them
    Given an installation where GTD holds Actions for "Areas/Garden.md" and Obsidian now has "Garden" only as a folder
    When GTD starts on the new version
    Then the Area "Garden" lists the Actions GTD held
    And "Areas/Garden.md" refers to the Area "Garden"
    And the first projection makes only the landing note "Areas/Garden.md", with 2 Actions, the folders "Areas/Work" and "Areas/Home", and each People note's ID

  Scenario: An old Area link opens the Area; an unknown one stays unavailable
    Given an installation that has already imported
    Then "Areas/Home.md" refers to the Area "Home" for links and tools
    And "Areas/Gone.md" refers to no Area

  Scenario Outline: An Area GTD cannot import exactly makes the Area import wait
    Given an installation where <case>
    When GTD starts on the new version
    Then the Projects are imported, the Area import waits naming "<category>", and the vault is unchanged
    And the panel and the Area tools say the Area import is waiting for "<category>"

    Examples:
      | case                                                    | category          |
      | two Area notes declare the same id                      | duplicate_id      |
      | an Area note's id is not an Area ID                     | id_not_an_area_id |
      | an Area's TODO section cannot be read exactly           | todo_unreadable   |
      | GTD holds an Area's Actions under another Area's ID     | owner_mismatch    |
      | GTD holds Actions for an Area note that has gone        | owner_unmatched   |

  Scenario: An unfinished Area rename is history
    Given an installation with an unfinished legacy rename of "Areas/Home.md" to "Areas/House.md"
    When GTD starts on the new version
    Then the Area "Home" is imported with the name its note has
    And the first projection makes the folders "Areas/Work" and "Areas/Home" and changes nothing else in the vault but each People note's ID

  Scenario: The first start after the People release imports every Person and role once, then writes only their IDs
    Given an installation with People notes and Relationships tables whose Projects and Areas are already imported
    When GTD starts on the new version
    Then every People note is a Person and every role is served from GTD
    And the Area that was only a folder has its note and no roles
    And the only change in the vault is one added ID property in each People note, including after another projection pass
    When GTD starts again
    Then no People import runs and the People and roles are the same

  Scenario Outline: A table GTD cannot import exactly makes the whole People import wait
    Given an installation whose Project "Fix the gate" has the Relationships row "<row>"
    When GTD starts on the new version
    Then the People import waits with the category <category> and imports no Person or role
    And the panel and the tools show no roles and say the import of People is waiting because of <category>
    And nothing in the vault changed
    When the row is corrected and GTD starts again
    Then every People note is a Person and every role is served from GTD

    Examples:
      | row                                            | category         |
      | \| Alex Example \| Builder \|                  | table_unreadable |
      | \| [[People/Nobody]] \| Builder \|             | person_missing   |
      | \| [[People/Alex Example/Meeting]] \| Builder \| | person_missing   |

  Scenario: A Project whose note is missing makes the People import wait
    Given an installation with People notes and Relationships tables whose Projects and Areas are already imported
    And someone deletes the note of the Project "Fix the gate" in Obsidian
    When GTD starts on the new version
    Then the People import waits with the category note_missing and imports no Person or role

  Scenario: The first start imports every Project's saved conversations once and writes nothing
    Given an installation whose Project notes have saved conversations in every state
    When GTD starts on the new version
    Then every Project's conversations are served from GTD in their order, with their return dates
    And GTD wrote nothing to the vault
    When GTD starts again
    Then no conversation import runs and the conversations are the same

  Scenario Outline: A conversation section GTD cannot import exactly makes the conversation import wait
    Given an installation whose Project notes have saved conversations in every state
    And the note of "Paint the fence" <problem>
    When GTD starts on the new version
    Then the conversation import waits with the category <category>, and the panel and the agent say so
    And GTD wrote nothing to the vault

    Examples:
      | problem                                         | category              |
      | has a line in Active conversations that is not a link | conversations_invalid |
      | has two Active conversations sections           | section_unreadable    |
      | still has the old Correspondence section        | legacy_section        |
