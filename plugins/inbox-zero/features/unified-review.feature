Feature: Review one decision at a time

  Scenario: Move between pending decisions and skip settled ones
    Given a review folder with decisions "A, B, C" in order
    When I start the unified review
    Then the current review decision is "A"
    When I go to the next review decision
    Then the current review decision is "B"
    When I go back in review
    Then the current review decision is "A"
    And no originals have been archived in unified review
    When I settle the current review decision
    Then the current review decision is "B"
    And only "A" have been archived in unified review
    When I go back in review
    Then the current review decision is "B"
    When I go to the next review decision
    And I go to the next review decision
    Then I can return to outstanding decisions
    When I return to outstanding decisions
    Then the current review decision is "B"
    When I settle the current review decision
    And I settle the current review decision
    Then the review round is clear

  Scenario: Move across a fetch boundary after archiving an earlier source
    Given a review folder with decisions "A, B, C, D, E, F, G" in order
    When I start the unified review
    And I go to the next review decision 4 times
    Then the current review decision is "E"
    When I settle the current review decision
    Then the current review decision is "F"
    When I go back in review
    Then the current review decision is "D"
    When I go to the next review decision
    Then the current review decision is "F"
    And only "E" have been archived in unified review

  Scenario: Scout a signup reminder across threads and keep an unrelated invoice separate
    Given a Tackle the Toad announcement with a reminder beyond the first fetch and an invoice from the same sender
    When I start the unified review
    Then the current decision cites "Announcement, Reminder"
    And each automatic scout received only its own original
    And the current decision uses a verified project and Area
    When I settle the current review decision
    Then only "Announcement, Reminder" have been archived in unified review
    And the current review decision is "Pay the December invoice"

  Scenario: Split grouped mail without archiving a source that still has a decision
    Given a Tackle the Toad announcement with a reminder beyond the first fetch and an invoice from the same sender
    When I start the unified review
    And I split the signup into a decision about entering and a decision about volunteering
    Then the current decision cites "Announcement, Reminder"
    When I settle the current review decision
    Then only "Reminder" have been archived in unified review
    And the current review decision is "Decide whether to volunteer"
    When I settle the current review decision
    Then only "Reminder, Announcement" have been archived in unified review

  Scenario: Ambiguous correspondence stays open until the user chooses what to combine
    Given a Tackle the Toad announcement and an ambiguous reminder in the same first fetch
    When I start the unified review
    Then the reminder is offered as possible related mail
    And no originals have been archived in unified review
    When I confirm that the reminder decision should be combined with the signup
    Then the current decision cites "Announcement, Reminder"
    And the invoice decision remains separate
    And no originals have been archived in unified review
