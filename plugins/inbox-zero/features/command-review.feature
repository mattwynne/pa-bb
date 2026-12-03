Feature: Review the outcome and approve exact Inbox Zero commands

  Scenario: A later reply changes an earlier outcome without replaying its command
    Given a command review conversation with seven originals and a saved action
    When an eighth reply completes the action
    Then the same review item explains the change and cites the later reply
    And the earlier action receipt is still verified

  Scenario: Shared sender evidence groups a signup and its reminder
    Given an admitted signup and reminder alongside an unrelated invoice from the same sender
    Then the command review groups the signup with its reminder
    And the invoice has its own review item

  Scenario: Review independently selected writes and reconcile a lost response after restart
    Given a command review offering a new event, project correspondence and project completion
    When I approve those three proposals and the move response is lost
    Then two commands are verified and one awaits verification
    When the command reviewer restarts and checks the operation
    Then the move is verified without dispatching it twice

  Scenario: Sender routing and Archive require distinct previews
    Given an uncategorized sender and a review with no content commands
    When I open Chat about this
    Then the discussion has the original evidence and no writes have been dispatched
    When I try to approve contact routing and Archive together
    Then the mixed preview is refused
    When I approve the exact contact routing
    Then the original is still in the review folder
    When I approve Archive separately
    Then the original has been archived explicitly

  Scenario: Fresh evidence is required after an ambiguous destination or changed approval
    Given a command review with an ambiguous calendar
    When I preview the event without choosing its calendar
    Then the event requires the missing calendar input
    When I choose a calendar and the email conversation changes before approval
    Then the stale command approval is refused without a provider write
