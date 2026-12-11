Feature: Areas are saved in GTD
  Every Area has an ID that GTD gives it once. Projects are filed by that ID, and an Area's Actions are kept in the
  same Action store as a Project's. Each Area command is one transaction. Obsidian is optional.

  Background:
    Given a GTD catalog with the top-level Areas "Home" and "Work"

  Scenario: Renaming an Area keeps its identity
    Given the Project "Paint the fence" filed in "Home"
    And the Area Action "Sweep the porch" in "Home"
    When I rename the Area "Home" to "House"
    Then the Area "House" is the Area that was "Home", with "Paint the fence" filed in it and the Action "Sweep the porch"
    And the journal records the rename once

  Scenario: Two top-level Areas cannot share a name
    When I rename the Area "Home" to "work"
    Then I am told that Area already exists
    And the Area "Home" keeps its name

  Scenario: A repeated rename changes nothing and a reused request is refused
    When I rename the Area "Home" to "House" twice with the same request
    Then the journal records the rename once
    When I reuse that request to rename "House" to "Garden"
    Then I am told the request conflicts

  Scenario: Filing a Project in a nested note records a child Area
    Given the Project "Paint the fence"
    When I file "Paint the fence" in the nested note "Areas/Home/Garden.md"
    Then "Garden" is a child Area of "Home"
    And "Paint the fence" is filed in "Garden"
    And the child Area was recorded with the filing, under the same request

  Scenario: A refused filing records no child Area
    When I file a Project that does not exist in the nested note "Areas/Home/Garden.md"
    Then there is no Area "Garden"

  Scenario: An Action can be added to a new Area as soon as GTD saved it
    Given the Project "Paint the fence"
    When I file "Paint the fence" in the nested note "Areas/Home/Garden.md"
    And I add the Action "Water the beds" to the Area "Garden"
    Then "Water the beds" is in the Next Actions of the Area "Garden"

  @installation
  Scenario: An Action can be added to a Project GTD has just created, before Obsidian has its note
    Given an installation that has imported its Areas
    And Obsidian is not connected
    When Inbox Zero asks GTD to create the Project "Open the reading club" in "Areas/School.md" with the Action "Book the room"
    And an agent creates the Project "Plan the fair" in "Areas/School.md" and adds the Action "Call the hall" to it
    Then "Book the room" is listed for "Open the reading club"
    And "Call the hall" is listed for "Plan the fair"

  @installation
  Scenario: An edit to an Area's TODO section in Obsidian is taken in, as for a Project
    Given an installation that has imported its Areas
    When someone changes the Action "Review the term" to "Review the whole term" in the note "Areas/School.md"
    And GTD checks Obsidian for changes
    Then the Area "Areas/School.md" lists "Review the whole term" and not "Review the term"

  @installation
  Scenario: A child Area's Actions follow its parent's rename
    Given an installation whose Area "Home" has a folder with the nested note "Areas/Home/Garden.md" a Project is filed in
    When an agent renames the Area "Home" to "House"
    And Obsidian catches up
    And someone adds the Action "Weed the beds" to the note "Areas/House/Garden.md"
    And GTD checks Obsidian for changes
    And an agent adds the Action "Mulch the beds" to the Area "Garden"
    And GTD checks Obsidian for changes
    Then the Area "Garden" and its note "Areas/House/Garden.md" list "Water the beds", "Weed the beds" and "Mulch the beds"

  @installation
  Scenario: A rename interrupted after an Area note without an id moved finishes later
    Given an installation whose Area "Home" has no id and has a folder with the nested note "Areas/Home/Garden.md" a Project is filed in
    And Obsidian refuses the next folder move
    When an agent renames the Area "Home" to "House"
    And Obsidian catches up
    And someone adds the Action "Weed the beds" to the note "Areas/House.md"
    And GTD checks Obsidian for changes
    Then the Area "House" is at "Areas/House.md" with its folder, and lists "Review the Area" and "Weed the beds"

  @installation
  Scenario: An agent starts a thread for an Area, as the panel does
    Given an installation with a personal BB project that has imported its Areas
    When an agent starts a thread for the Area "School"
    Then a personal thread titled "School" is started, linked to the Area "School"
    When the agent asks again with the same request
    Then no second thread is started

  @installation
  Scenario: An Area that is only a folder gets its note with its Actions in order once Obsidian takes it
    Given an installation whose Area "Garden" is only a folder holding the note "Areas/Garden/Beds.md", and Obsidian refuses new notes
    When an agent adds the Actions "Dig the beds", "Sow the seeds" and "Water the rows" to the Area "Garden"
    And Obsidian catches up
    Then GTD's out-of-step view says of the Area "Garden": "Obsidian did not create the Area note. GTD tries again shortly."
    When Obsidian takes new notes again
    And Obsidian catches up
    Then the note "Areas/Garden.md" declares the Area "Garden" and lists "Water the rows", "Sow the seeds" and "Dig the beds", in GTD's order
    And GTD lists the Area "Garden" at "Areas/Garden.md", and its out-of-step view shows nothing held or waiting
    And only that note was added to the vault, and nothing else in it changed

  @installation
  Scenario: The owner's edits to an Area's new note are taken in, and its Standard reaches it
    Given an installation whose Area "Garden" is only a folder holding the note "Areas/Garden/Beds.md", and Obsidian refuses new notes
    And an agent adds the Actions "Dig the beds", "Sow the seeds" and "Water the rows" to the Area "Garden"
    And Obsidian takes new notes again
    And Obsidian catches up
    When someone changes the Action "Dig the beds" to "Dig the north beds" in the note "Areas/Garden.md"
    And GTD checks Obsidian for changes
    Then the Area "Areas/Garden.md" lists "Water the rows", "Sow the seeds" and "Dig the north beds"
    When an agent saves the Standard "Beds weeded weekly." for the Area "Garden"
    And Obsidian catches up
    Then the note "Areas/Garden.md" has the Standard "Beds weeded weekly."

  @installation
  Scenario: An Area that is only a folder takes the note left after a sync conflict as its note, with its Actions and Standard
    Given an installation whose Area "Garden" is only a folder holding the note "Areas/Garden/Beds.md", and Obsidian has an unresolved sync conflict on "Areas/Garden.md"
    And an agent adds the Actions "Dig the beds", "Sow the seeds" and "Water the rows" to the Area "Garden"
    And Obsidian catches up
    Then GTD's out-of-step view says of the Area "Garden": "Obsidian has an unresolved sync conflict on the Area note. GTD keeps its own copy and leaves the note alone until the conflict is resolved in Obsidian."
    When the conflict is resolved in Obsidian, leaving "Areas/Garden.md" with the Area "Garden"'s id and:
      """
      ## Standard

      Beds weeded weekly.

      ## TODO

      - [ ] Water the rows
      - [ ] Sow the seeds
      - [ ] Dig the beds

      ## Notes

      Compost first.
      """
    And Obsidian catches up
    Then GTD lists the Area "Garden" at "Areas/Garden.md", and its out-of-step view shows nothing held or waiting
    And the note "Areas/Garden.md" is as the conflict left it, and no note was created
    And GTD reads the Standard of the Area "Garden" as "Beds weeded weekly."

  @installation
  Scenario: A task line in an Area's existing note that GTD does not hold is taken in, and GTD writes its own Actions as it holds them
    Given an installation whose Area "Garden" is only a folder holding the note "Areas/Garden/Beds.md", and Obsidian has an unresolved sync conflict on "Areas/Garden.md"
    And an agent adds the Actions "Dig the beds", "Sow the seeds" and "Water the rows" to the Area "Garden"
    And Obsidian catches up
    When the conflict is resolved in Obsidian, leaving "Areas/Garden.md" with the Area "Garden"'s id and:
      """
      ## Standard

      Beds weeded weekly.

      ## TODO

      - [x] Water the rows
      - [ ] Sow the seeds
      - [ ] Prune the hedge
      """
    And Obsidian catches up
    Then the Area "Areas/Garden.md" lists "Dig the beds", "Water the rows", "Sow the seeds" and "Prune the hedge"
    And the note "Areas/Garden.md" has the task lines:
      """
      - [ ] Dig the beds
      - [ ] Water the rows
      - [ ] Sow the seeds
      - [ ] Prune the hedge
      """
    And the note "Areas/Garden.md" has the Standard "Beds weeded weekly."
    And GTD logged that it took in the note's lines: "matched=2 rewritten=1 new=1"

  @installation
  Scenario: An Area note held by a sync conflict is looked at again only when the Areas folder changes, and is taken on the next pass once resolved
    Given an installation whose Area "Garden" is only a folder holding the note "Areas/Garden/Beds.md", and Obsidian has an unresolved sync conflict on "Areas/Garden.md"
    And Obsidian catches up
    And GTD's out-of-step view says of the Area "Garden": "Obsidian has an unresolved sync conflict on the Area note. GTD keeps its own copy and leaves the note alone until the conflict is resolved in Obsidian."
    When GTD runs its minute checks 5 more times
    Then in those checks GTD logged nothing about the projection and asked Obsidian to create nothing
    And GTD's out-of-step view says of the Area "Garden": "Obsidian has an unresolved sync conflict on the Area note. GTD keeps its own copy and leaves the note alone until the conflict is resolved in Obsidian."
    When the conflict is resolved in Obsidian, leaving "Areas/Garden.md" with the Area "Garden"'s id and:
      """
      ## TODO
      """
    And GTD runs its minute checks 1 more times
    Then GTD lists the Area "Garden" at "Areas/Garden.md", and its out-of-step view shows nothing held or waiting
    And in those checks GTD logged one projection line, that it was complete, and asked Obsidian to create nothing

  @installation
  Scenario: A held Area note that the owner fixes without changing the Areas folder's listing is taken within the hour
    Given an installation whose Area "Garden" is only a folder holding the note "Areas/Garden/Beds.md", and someone's note "Areas/Garden.md" without an id
    And Obsidian catches up
    And GTD's out-of-step view says of the Area "Garden": "Another note or folder in Obsidian already has the name GTD would give the Area note. GTD leaves the note where it is until that name is free."
    When someone adds the Area "Garden"'s id to the note "Areas/Garden.md"
    And GTD runs its minute checks 5 more times
    Then in those checks GTD logged nothing about the projection and asked Obsidian to create nothing
    When an hour passes and GTD runs its minute checks 1 more times
    Then GTD lists the Area "Garden" at "Areas/Garden.md", and its out-of-step view shows nothing held or waiting
    And in those checks GTD logged one projection line, that it was complete, and asked Obsidian to create nothing

  @installation
  Scenario: Where Obsidian cannot make folders, each Area's folder waits in words, is logged once and looked at again within the hour
    Given an installation whose Areas "Home" and "Work" are notes without folders, and Obsidian cannot make folders
    And Obsidian catches up
    Then GTD's out-of-step view says of the Area "Home": "The Obsidian plugin cannot make the Area's folder yet. GTD keeps the Area and makes its folder beside the note once Obsidian can."
    When GTD runs its minute checks 5 more times
    Then in those checks GTD logged nothing about the projection and asked Obsidian to make no folder
    When Obsidian can make folders
    And GTD runs its minute checks 5 more times
    Then in those checks GTD logged nothing about the projection and asked Obsidian to make no folder
    When an hour passes and GTD runs its minute checks 1 more times
    Then GTD lists the Area "Home" at "Areas/Home.md", and its out-of-step view shows nothing held or waiting
    And in those checks GTD logged one projection line, that it was complete with 2 folders made
    And only the empty folders "Areas/Home" and "Areas/Work" were added to the vault, and nothing else in it changed
