Feature: Verify a reference update and the time correction on an existing invitation

  Scenario: A confirmed reference awaits the same calendar event after restart
    Given a reviewed school invitation and an existing school reference
    When I approve its exact time correction and reference update together
    Then the reference is saved once and the invitation remains in its folder
    When I finish the proposed change on the same Fastmail event and check after restart
    Then the calendar time is verified and the eligible invitation is archived

  Scenario: A different calendar change leaves the verified reference and the original in place
    Given a reviewed school invitation and an existing school reference
    When I approve its exact time correction and reference update together
    And Fastmail shows a different saved time on the same event
    Then I see the proposed and observed times with the verified reference
    And no invitation has been archived

  Scenario: Resolve a closed partial attempt without saving the reference again
    Given a reviewed school invitation and an existing school reference
    When I approve its exact time correction and reference update together
    And Fastmail shows a different saved time on the same event
    And I close the partial attempt and reopen Inbox Zero
    And I resolve the remaining decision with the original kept
    Then the verified note stays saved once and the kept invitation is outside automatic archive
