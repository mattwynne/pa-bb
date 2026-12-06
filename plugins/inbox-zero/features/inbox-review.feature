Feature: Inbox Zero Review
  One review queues conversations from one Fastmail mailbox oldest first. Each email gets a typed checklist.
  Review runs the approved rows itself, confirms each one and then archives the email.

  Scenario: Decisions advance while the next five conversations prepare
    Given the Screener contains eight conversations
    When I open Review on Screener
    Then only the first six conversations have started preparing
    When the race receipt and club newsletter cards are ready
    Then the race receipt is current
    And the next five conversations are in Preparing
    When I apply the race receipt checklist with its recommended rows
    Then the club newsletter is current before the first write runs
    And the bike service reminder enters Preparing while the community event stays Up next
    And the next five conversations are in Preparing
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

  Scenario: A ready card can advance ahead of an unfinished conversation
    Given the Screener contains eight conversations
    When I open Review on Screener
    And the newsletter preparation finishes before the receipt
    Then only the newsletter is in Now
    And the bike service reminder is still Up next
    When the school reply preparation finishes
    And the receipt preparation finishes
    And I restart the plugin
    Then only the newsletter is in Now
    When I apply the newsletter checklist
    Then the race receipt is current

  Scenario: A refresh stays with the current card when an earlier card becomes ready
    Given the Screener contains the race receipt, club newsletter, school reply and club AGM
    When I open Review on Screener
    And the newsletter preparation finishes before the receipt
    And I request a newsletter refresh while its thread is still busy
    And the receipt preparation finishes
    Then the newsletter refresh stays in Now and approval is refused
    When the newsletter refresh finishes
    Then the refreshed newsletter stays in Now and its earlier approval is refused
    When I apply the newsletter checklist
    Then the race receipt is current

  Scenario: Skip sends the current decision to the back of the queue
    Given a ready review
    When I skip the receipt
    Then the newsletter is current and the receipt is last
