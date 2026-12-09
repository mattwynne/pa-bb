Feature: Projects are saved in GTD
  GTD commits every Project command to its own catalog. Obsidian is optional.

  Background:
    Given a GTD catalog with the Areas "Home" and "Work"
    And Obsidian is not connected

  Scenario: Create a Project
    When I create the Project "Paint the fence" in "Home"
    Then "Paint the fence" is an Active Project in "Home"

  Scenario: Two Projects cannot share a title
    Given the Project "Paint the fence"
    When I create the Project "Paint the fence" in "Work"
    Then I am told that Project already exists
    And there is still one Project called "Paint the fence"

  Scenario: Rename keeps the Project's identity
    Given the Project "Paint the fence" with the Action "Buy paint" and a linked thread
    When I rename it to "Paint the back fence"
    Then it is the same Project with the Action "Buy paint" and its linked thread

  Scenario: Mark Done and reopen
    Given the Active Project "Paint the fence" with the open Action "Buy paint"
    When I mark it Done
    Then it is listed under Done and "Buy paint" is not in Next Actions
    When I reopen it
    Then it is listed under Active and "Buy paint" is in Next Actions

  Scenario: Move to Someday
    Given the Active Project "Learn the cello"
    When I move it to Someday
    Then it is listed under Someday and its Actions are not in Next Actions

  Scenario: Defer until a date
    Given the Active Project "Plan the garden"
    When I defer it until 2027-03-01
    Then it is Deferred until 2027-03-01 and its Actions are not in Next Actions

  Scenario: A deferred Project returns when its date arrives
    Given the Project "Plan the garden" deferred until 2027-03-01
    When the date is 2027-03-01
    Then it is Active with no deferral date

  Scenario: Assign Areas
    Given the Project "Paint the fence" in "Home"
    When I assign it to "Home" and "Work"
    Then it is listed in both "Home" and "Work"

  Scenario: Work with a Project's Actions
    Given the Project "Paint the fence"
    When I add the Action "Buy paint"
    And I complete "Buy paint"
    Then "Buy paint" is Done on "Paint the fence"

  Scenario: Turn an Action into a Project
    Given the Project "Paint the fence" with the Action "Fix the gate"
    When I turn "Fix the gate" into a Project
    Then "Fix the gate" is an Active Project in the same Areas
    And "Paint the fence" no longer has that open Action

  Scenario: Repeating a request does nothing new
    Given I marked "Paint the fence" Done with request "r1"
    When request "r1" arrives again
    Then the answer is the same as the first time
    And the journal has one entry for "r1"

  Scenario: Every change is journaled
    Given the Project "Paint the fence"
    When I rename "Paint the fence" to "Paint the back fence"
    Then the journal's latest entry records the rename with the old and new titles

  Scenario: Changes survive a restart
    Given I renamed, deferred and added an Action to "Paint the fence"
    When GTD restarts
    Then the Project has the same ID, title, status, deferral date and Actions

  Scenario: A change is applied as soon as GTD has saved it
    Given Inbox Zero asks to add the Action "Reply to the plumber" to "Paint the fence"
    When GTD saves the Action
    Then the request is reported as applied
