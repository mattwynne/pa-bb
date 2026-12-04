Feature: Inbox Zero decision deck
  Scenario: Decisions advance while the next two conversations prepare
    Given the Screener folder contains the race receipt, club newsletter and school reply
    When I start the deck
    Then exactly three email threads have started preparing
    When the race receipt and club newsletter cards are ready
    Then the race receipt is current
    When I choose Record receipt on project and archive
    Then the club newsletter is current before the first write runs
    When I submit a free-text decision for the club newsletter
    Then only the race receipt instruction has reached its thread
    When the receipt thread submits its report but is still running
    Then only the race receipt instruction has reached its thread
    When the receipt thread finishes
    Then the club newsletter's own thread receives its exact instruction
    And the receipt result appears as a separate report

  Scenario: Missing report stays unverified and questions stay in their thread
    Given a ready decision deck
    When I ask a question about the race receipt
    Then it goes to the receipt thread as a read-only question
    When the question turn finishes
    Then the race receipt is current
    When I choose Record receipt on project and archive
    And the receipt thread finishes without a report
    Then the receipt result needs verification

  Scenario: Stop releases unsent choices and waits for running execution
    Given a ready decision deck
    When I choose Record receipt on project and archive
    And I submit a free-text decision for the club newsletter
    And I stop review
    Then the newsletter returns to ready with no dispatch
    And the receipt execution remains running
    And school preparation can settle without interrupting its thread

  Scenario: Restarts attach to existing preparation and never resend a decision
    Given the Screener folder contains the race receipt, club newsletter and school reply
    When thread creation succeeds but its reply is lost
    And I restart the plugin
    Then the prepared threads are recovered by metadata without duplicates
    When the race receipt and club newsletter cards are ready
    And I choose Record receipt on project and archive
    And I restart the plugin
    Then only the race receipt instruction has reached its thread
    When the receipt thread finishes without a report
    Then the receipt result needs verification

  Scenario: Cards follow the selected folder order even when preparation finishes out of order
    Given the Screener folder contains the race receipt, club newsletter and school reply
    When I start the deck with only one card ahead
    Then only the receipt and newsletter are preparing
    When the newsletter preparation finishes before the receipt
    Then the receipt is shown once it is ready
    When I choose Record receipt on project and archive
    Then the newsletter becomes current and school preparation can start
