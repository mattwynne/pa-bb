Feature: Track the corresponding external reply and its Waiting For action

  Scenario: A reply sent outside BB after archive creates one wait and distinguishes a promise from a confirmed time
    Given a captured reply whose incoming original was already archived
    When I reply from my own mail client and Fastmail lists duplicate copies and an unrelated outgoing email
    And Inbox Zero checks the same provider observations after restart
    Then only the corresponding reply completes its action and creates one Waiting For item
    When I review a promise to text the time on Wednesday
    Then Inbox Zero shows a neutral promise date and GTD Waiting For has the dated follow-up
    When I review the verified reply that confirms the actual time
    Then the same Waiting For item is complete and a separate calendar suggestion is visible

  Scenario: A confirmed draft is visible for review and leaves sending to the user
    Given a captured reply whose incoming original was already archived
    When I approve a Fastmail reply draft
    Then the linked action is In Progress and the verified draft is available
    And the draft is still ready without a second save after restart

  Scenario: Two possible sent replies require selection of the exact one
    Given a captured reply whose incoming original was already archived
    When another outgoing message also replies directly to the source
    Then the two sent candidates are visible and neither completes the action
    When I select the corresponding verified sent reply
    Then only the corresponding reply completes its action and creates one Waiting For item

  Scenario Outline: A lost draft outcome waits for evidence and never replays
    Given a captured reply whose incoming original was already archived
    When the approved draft response is lost
    Then checking the same draft after restart sends no additional draft request
    When Fastmail observes the verified send "<visibility>"
    Then only the corresponding reply completes its action and creates one Waiting For item

    Examples:
      | visibility               |
      | after the draft appears  |
      | before any draft appears |

  Scenario: A reply sent after the incoming email but before capture can complete its action
    Given I capture an incoming email that I already replied to from my own client
    When Inbox Zero checks the same provider observations after restart
    Then only the corresponding reply completes its action and creates one Waiting For item
