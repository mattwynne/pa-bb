Feature: People and roles are saved in GTD
  A Person has an ID GTD gives them once and the path of their People note, which finds them. A role names a Project
  or Area, a Person and the role text. Each role change is one transaction. Obsidian is optional for People GTD knows.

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
