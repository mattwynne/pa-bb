Feature: An existing installation upgrades itself
  The first start of the new version imports the Project catalog once, completely or not at all.

  Scenario: The first start imports everything
    Given an installation whose Projects live in Obsidian, in every status
    When GTD starts on the new version
    Then every Project is served from GTD with its previous ID, status, deferral date, Areas, Actions and linked threads
    And the first projection changes nothing in the vault

  Scenario: The import happens once
    Given an installation that has already imported
    When GTD starts again
    Then no import runs and later GTD changes are kept

  Scenario: An import that cannot complete leaves things as they were
    Given the vault cannot be read completely
    When GTD starts on the new version
    Then GTD works the way it did before the update
    And it reports that the import is waiting and why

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
    Then it lists each such Project with its reason and changes nothing
    When GTD starts on the new version
    Then the import waits listing the same Projects and nothing in the vault changes

  Scenario: An agent's prepared Area change works as before
    Given an installation that has already imported
    When an agent prepares and then applies assigning "Fix the gate" to only "Areas/Work.md"
    Then "Fix the gate" belongs to only "Areas/Work.md"

  Scenario: A Project created at a requested note path can be found by that path
    Given an installation that has already imported
    When an agent creates the Project note "Projects/Active/Build a shed.md"
    Then that path refers to the new Project
    And after it is renamed, another Project note at that path is refused
