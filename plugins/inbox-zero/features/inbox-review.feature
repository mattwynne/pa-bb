Feature: Approve the email thread's Inbox Zero plan
  Scenario: An empty plan can be approved only after preparation
    Given the venue email is being prepared
    Then there is no plan to approve
    When the email thread marks an empty plan ready
    And the owner approves on the board with archive enabled
    Then the email stays in Applying until the thread has finished
    When the plan has finished
    Then the board records an archive

  Scenario: A changed draft plan requires fresh approval
    Given a ready plan for the venue email
    When the thread reorders the steps before approval
    Then the old board approval is refused

  Scenario: An archive-only card can be completed from its own review thread
    Given the venue email is being prepared
    When the email thread marks an empty plan ready
    And the exact archive-only card is approved in its review thread
    Then the email stays in Applying until the thread has finished
    When the plan has finished
    Then the board records an archive

  Scenario: An approved plan can be reworded in its own conversation
    Given a ready plan for the venue email
    When the owner approves in the email thread
    And the thread rewords the deposit step while working
    Then Applying shows both plans and does not need the owner
    When the plan has finished
    Then the board records an archive

  Scenario: A pending native approval or a new effect needs the owner
    Given a ready plan for the venue email
    When the owner approves in the email thread
    And a native approval is pending
    Then Applying asks the owner to respond in the thread
    When the native approval has settled
    And the thread goes idle asking about a new effect
    Then Applying shows the decision needed from the owner

  Scenario: Invalid Checklist data disables approval
    Given a ready plan for the venue email
    When Checklist returns invalid data
    Then the plan becomes unavailable and approval is refused

  Scenario: A reply from someone else sends the conversation back to be prepared again
    Given a ready plan for the venue email
    When the owner approves on the board with archive enabled
    And Dana replies in the conversation before the plan has finished
    When the plan has finished
    Then Review prepares the conversation again in the same thread without archiving

  Scenario: An email already moved out of the folder finishes as Done
    Given a ready plan for the venue email
    When the owner approves on the board with archive enabled
    And the venue email leaves the folder before the plan has finished
    When the plan has finished
    Then the board records that the email had already moved

  Scenario: New mail in the folder after the reviewed email moved is prepared again
    Given a ready plan for the venue email
    When the owner approves on the board with archive enabled
    And the venue email leaves the folder before the plan has finished
    And a new message in the same conversation arrives in the folder
    When the plan has finished
    Then Review prepares the conversation again in the same thread without archiving

  Scenario: New mail in the second conversation returns the entire review for preparation
    Given two related Fastmail conversations share one ready review
    When a new sender replies in the second conversation after approval
    Then neither reviewed message is archived and both return to the same review thread
