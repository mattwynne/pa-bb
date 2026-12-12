Feature: Approve the email thread's Inbox Zero plan
  Scenario: An empty plan can be approved only after preparation
    Given the venue email is being prepared
    Then there is no plan to approve
    When the email thread marks an empty plan ready
    And I approve on the board with archive enabled
    Then the email stays in Applying until the thread has finished
    When the plan has finished
    Then the board records an archive

  Scenario: A changed draft plan requires fresh approval
    Given a ready plan for the venue email
    When the thread reorders the steps before approval
    Then the old board approval is refused

  Scenario: An approved plan can be reworded in its own conversation
    Given a ready plan for the venue email
    When I approve in the email thread with archive disabled
    And the thread rewords the deposit step while working
    Then Applying shows both plans and does not need the owner
    When the plan has finished
    Then the board leaves the email in the mailbox

  Scenario: A pending native approval or a new effect needs the owner
    Given a ready plan for the venue email
    When I approve in the email thread with archive disabled
    And a native approval is pending
    Then Applying asks the owner to respond in the thread
    When the native approval has settled
    And the thread goes idle asking about a new effect
    Then Applying shows the decision needed from the owner

  Scenario: Invalid Checklist data disables approval
    Given a ready plan for the venue email
    When Checklist returns invalid data
    Then the plan becomes unavailable and approval is refused

  Scenario: New related mail holds the approved archive
    Given a ready plan for the venue email
    When I approve on the board with archive enabled
    And a related message arrives before the plan has finished
    When the plan has finished
    Then Review leaves the email for the owner to check

  Scenario: An email already moved out of the folder finishes as Done
    Given a ready plan for the venue email
    When I approve on the board with archive enabled
    And the venue email leaves the folder before the plan has finished
    When the plan has finished
    Then the board records that the email had already moved

  Scenario: New mail in the folder holds the approved archive after the reviewed email moved
    Given a ready plan for the venue email
    When I approve on the board with archive enabled
    And the venue email leaves the folder before the plan has finished
    And a new message in the same conversation arrives in the folder
    When the plan has finished
    Then Review leaves the email for the owner to check
