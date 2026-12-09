Feature: Obsidian shows what GTD decided
  The projection makes the vault match the catalog. It never changes the catalog.

  Background:
    Given a GTD catalog connected to a vault
    And the Active Project "Paint the fence" with a note and a companion folder

  Scenario: A status change moves the note
    When I mark "Paint the fence" Done
    Then its note and companion folder are in the Done folder
    And the rest of the note is unchanged

  Scenario: A new Project gets a note
    When I create the Project "Fix the gate" in "Home"
    Then the Active folder has a note "Fix the gate" linked to "Home"

  Scenario: A rename renames the note
    When I rename "Paint the fence" to "Paint the back fence"
    Then its note and companion folder carry the new name
    And links to the Project still resolve

  Scenario: Deferral and Areas appear in the note
    When I defer "Paint the fence" until 2027-03-01 and assign it to "Work"
    Then its note is in the Deferred folder with that date and a link to "Work"

  Scenario: Obsidian catches up after being away
    Given Obsidian is not connected
    And I mark "Paint the fence" Done and then reopen it
    When Obsidian is connected again
    Then its note is in the Active folder

  Scenario: An interrupted move is finished later
    Given a move to Done stopped after the note moved and before its companion folder did
    When the projection runs again
    Then both the note and the companion folder are in the Done folder

  Scenario: Running the projection twice changes nothing the second time
    Given the projection has brought the vault up to date
    When the projection runs again
    Then nothing in the vault changes

  Scenario: A projection failure never undoes a GTD change
    Given Obsidian refuses to move the note
    When I mark "Paint the fence" Done
    Then the Project is Done in GTD
    And GTD shows that Obsidian is not yet updated for it

  Scenario: A change made in Obsidian is not read back
    When someone moves the note into the Done folder in Obsidian
    Then "Paint the fence" is still Active in GTD

  Scenario: A note that has gone missing is not recreated
    Given someone deletes the note for "Paint the fence" in Obsidian
    When I rename "Paint the fence" to "Paint the back fence"
    Then no note is created for it
    And GTD shows that Obsidian is not yet updated for "Paint the back fence" because its note is missing

  Scenario: A name that links to another Project is not reused for a note
    Given the Project "Fix the gate" was once called "Mend the gate"
    When I rename "Paint the fence" to "Mend the gate"
    Then the note for "Mend the gate" keeps its old name
    And GTD shows that Obsidian is not yet updated for "Mend the gate" because the name is taken

  Scenario: Changing only letter case renames the note
    When I rename "Paint the fence" to "Paint The Fence"
    Then its note and companion folder are called "Paint The Fence"

  Scenario: Renaming an Area renames its note and companion folder, and its Projects link to the new name
    Given GTD has imported the Areas and "Home" has a companion folder
    When I rename the Area "Home" to "House"
    Then the Area note and companion folder are called "House"
    And the note for "Paint the fence" links to "Areas/House.md"

  Scenario: A child Area follows its parent's companion folder
    Given GTD has imported the Areas and "Home" has a companion folder
    And the nested note "Areas/Home/Garden.md"
    And I file "Paint the fence" in the nested note "Areas/Home/Garden.md"
    When I rename the Area "Home" to "House"
    Then the note for "Paint the fence" links to "Areas/House/Garden.md"
    And "Areas/Home/Garden.md" still refers to the Area "Garden"

  Scenario: Filing a Project in a nested note links it there and creates no note
    Given GTD has imported the Areas and "Home" has a companion folder
    And the nested note "Areas/Home/Garden.md"
    When I file "Paint the fence" in the nested note "Areas/Home/Garden.md"
    Then the note for "Paint the fence" links to "Areas/Home/Garden.md"
    And no note was created

  Scenario: An Area note that has gone missing is not recreated
    Given GTD has imported the Areas and "Home" has a companion folder
    And someone deletes the note for the Area "Home" in Obsidian
    When I rename the Area "Home" to "House"
    Then no note is created for it
    And GTD shows that Obsidian is not yet updated for the Area "House" because its note is missing

  Scenario: A role change appears in the note's Relationships table
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      """
    And GTD has imported People and roles
    When I give "Sam Example" the role "Owner" on the Project "Paint the fence"
    Then the note for "Paint the fence" has this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      | [[People/Sam Example]] | Owner |
      """
    And the rest of the note for "Paint the fence" is unchanged

  Scenario: Rows keep the link text they had
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | :--- | ---: |
      | [[People/Alex Example\|Alex]] | Painter |
      |[[People/Sam Example]]|Owner|
      """
    And GTD has imported People and roles
    When I give "Alex Example" the role "Lead painter" on the Project "Paint the fence"
    Then the note for "Paint the fence" has this Relationships table:
      """
      | Person | Role |
      | :--- | ---: |
      | [[People/Alex Example\|Alex]] | Lead painter |
      |[[People/Sam Example]]|Owner|
      """

  Scenario: A note with no Relationships section gets one when its first role is added
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    Then the note for "Paint the fence" has this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      """

  Scenario: A new Project's first role fills the empty table GTD wrote into its note
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    And I create the Project "Fix the gate" in "Home"
    When I give "Alex Example" the role "Builder" on the Project "Fix the gate"
    Then the note for "Fix the gate" has this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Builder |
      """

  Scenario: A table edited in Obsidian is left alone and the note waits
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      """
    And GTD has imported People and roles
    And someone adds the row "| [[People/Sam Example]] | Neighbour |" to the table for "Paint the fence" in Obsidian
    When I give "Sam Example" the role "Owner" on the Project "Paint the fence"
    Then the note for "Paint the fence" still has the row "| [[People/Sam Example]] | Neighbour |"
    And GTD shows that Obsidian is not yet updated for the roles on "Paint the fence" because relationships_edited
    And the Project "Paint the fence" lists "Alex Example" as "Painter" and "Sam Example" as "Owner"

  Scenario: A table Obsidian already shows as GTD decided settles without a write
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      """
    And GTD has imported People and roles
    And someone adds the row "| [[People/Sam Example]] | Owner |" to the table for "Paint the fence" in Obsidian
    When I give "Sam Example" the role "Owner" on the Project "Paint the fence"
    Then nothing more was written to the vault and nothing waits

  Scenario: A missing note is not recreated for a role change
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    And someone deletes the note for "Paint the fence" in Obsidian
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    Then no note is created for it
    And GTD shows that Obsidian is not yet updated for the roles on "Paint the fence" because note_missing

  Scenario: Running the role projection twice changes nothing the second time
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    And I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    And the projection has brought the vault up to date
    When the projection runs again
    Then nothing in the vault changes
