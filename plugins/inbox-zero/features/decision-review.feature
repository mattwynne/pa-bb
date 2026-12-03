Feature: Review a Fastmail folder and capture its commitments

  Scenario: One unresolved concert holds the bulletin
    Given the bulletin and teacher correction have been scouted oldest first
    When I reopen the teacher's discussion twice
    And I save the corrected consent-form action in the School Area
    Then the saved action links the bulletin and correction
    And only the correction has been archived
    When I dismiss the concert
    Then both originals have been archived once

  Scenario: A split keeps all relevant originals in review
    Given a grouped review decision for the bulletin and correction
    When I split the consent form from the concert
    And I save the corrected consent-form action in the School Area
    Then only the correction has been archived

  Scenario: Restart after a lost capture response
    Given the bulletin and teacher correction have been scouted oldest first
    And the response to a successful capture will be lost
    When I save the corrected consent-form action in the School Area
    And the review service restarts
    Then the saved action links the bulletin and correction
    And only the correction has been archived
    And the GTD write was dispatched once

  Scenario: Restart after a lost archive response
    Given the bulletin and teacher correction have been scouted oldest first
    And the response to a successful archive will be lost
    When I save the corrected consent-form action in the School Area
    And the review service restarts
    Then only the correction has been archived
    And the correction archive is verified

  Scenario: An unavailable scout cannot release an original
    Given the bulletin was opened with automatic scouting unavailable
    When I record and dismiss a manual concert finding
    Then no email has been archived
    And a standing cleanup rule yields to the review

  Scenario: New evidence makes a queued archive ineligible
    Given the bulletin and teacher correction have been scouted oldest first
    And the next archive will be rejected before applying
    When I save the corrected consent-form action in the School Area
    And I add an open decision on the correction
    And I check pending results
    Then no email has been archived

  Scenario: An external mailbox move is preserved
    Given the bulletin and teacher correction have been scouted oldest first
    When somebody files the correction in a different mailbox
    And I save the corrected consent-form action in the School Area
    Then no email has been archived
    And the external move is reported

  Scenario: New conversation evidence requires review again
    Given the bulletin and teacher correction have been scouted oldest first
    When the provider reports a changed conversation
    And I save the corrected consent-form action in the School Area
    Then the consent-form decision is open
    And no email has been archived
    And there was no GTD write

  Scenario: An unresolved unsubscribe stays with its exact issue after restart
    Given two scouted issues from the same verified mailing list
    When I request unsubscribe for the first issue and its provider response is lost
    And I check the request after a restart
    Then the first issue has one recorded attempt and the second still needs a decision
    When I close the first request after checking the original
    Then the first issue still has other unresolved review work
