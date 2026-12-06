Feature: Inbox Zero Review
  One review works through one Fastmail mailbox, oldest first. Each email gets a typed checklist.
  Review runs the approved rows itself, confirms each one and then archives the email.

  Scenario: Decisions advance while the next two conversations prepare
    Given the Screener contains the race receipt, club newsletter, school reply and club AGM
    When I open Review on Screener
    Then exactly three email threads have started preparing
    When the race receipt and club newsletter cards are ready
    Then the race receipt is current
    When I apply the race receipt checklist with its recommended rows
    Then the club newsletter is current before the first write runs
    And the club AGM starts preparing
    When the receipt write finishes
    Then the receipt result shows each row as done and the email as archived
    When I archive the receipt from Done
    Then the receipt thread is archived and the entry leaves the board

  Scenario: Questions and changes stay in the email's thread
    Given a ready review
    When the receipt thread revises its checklist at the owner's request
    Then the receipt card shows the revised checklist with a notice
    And the earlier approval is refused
    And no write has run

  Scenario: Restarts attach to existing preparation and never resend it
    Given the Screener contains the race receipt, club newsletter, school reply and club AGM
    When thread creation succeeds but its reply is lost
    And I restart the plugin
    Then the prepared threads are recovered by metadata without duplicates

  Scenario: Cards follow the mailbox order even when preparation finishes out of order
    Given the Screener contains the race receipt, club newsletter, school reply and club AGM
    When I open Review on Screener
    And the newsletter preparation finishes before the receipt
    Then no card is shown yet
    When the receipt preparation finishes
    Then the race receipt is current

  Scenario: Skip sends the current decision to the back of the queue
    Given a ready review
    When I skip the receipt
    Then the newsletter is current and the receipt is last
