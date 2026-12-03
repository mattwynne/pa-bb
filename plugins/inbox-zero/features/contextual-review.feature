Feature: Prepare evidence and decide how each email belongs in GTD

  Scenario: Opening a bulletin reveals an unrelated-thread correction before an exact action update
    Given a bulletin with a consent form and a separate agenda item
    When I open the review round
    Then the teacher correction is already offered and its body has not been sent to the model
    When I review the selected correction with its separate consent and confirm the existing action edit
    Then the Thursday action is corrected and the bulletin remains for the agenda decision
    When I capture the concert for the offered agenda
    Then the bulletin can archive

  Scenario: A new project and a Someday item capture their first linked action independently
    Given mail about a new outcome and another idea for Someday
    When I open the review round
    Then the new-project question offers an outcome and a separate Someday destination
    When I approve the project outcome and initial action and reopen the round
    Then exactly one confirmed project contains the source link and the Someday item remains open
    When I capture the separate idea for Someday
    Then the idea is linked in its Someday destination

  Scenario: A verified news grouping leaves another commitment open
    Given three reports of one fundraiser and a commitment on the anchor email
    When I open the review round
    Then both related reports are visible before I enter any search terms
    When I verify and acknowledge the grouped fundraiser news
    Then the two independent reports can archive and the anchor still needs its other decision

  Scenario: Filing an exact current email for later keeps its independent decision
    Given an Inbox email with an existing unrelated label and one open decision
    When I open the review round
    And I approve filing that original in Paperwork
    Then the filing preserves the unrelated label and prepares the same decision in Paperwork

  Scenario: An identified invite and reference have a concrete preview before manual editing
    Given a time correction that names an existing event and reference
    When I open the review round
    Then the chosen event and note and the proposed Vancouver time are already available

  Scenario: If two cross-thread corrections might fit, their resolution needs an exact choice
    Given a trip bulletin and two possible separate corrections
    When I open the review round
    Then both trip candidates are visible and capture stays blocked
    When I link only the correction for the correct trip
    Then the unchosen correction stays outside the decision

  Scenario: A handled quick task and a later decision have different GTD outcomes
    Given a quick task and a question to revisit in one email
    When I open the review round
    And I confirm that the quick task was already handled
    Then the email stays open for the deferred question and no redundant task exists
    When I capture what needs further thought in the selected Area
    Then the linked question is captured and the email can archive

  Scenario: A newly linked correction updates the existing verified GTD action
    Given a captured Friday action whose original still has a separate decision
    When a separate Thursday correction appears and I link that original
    Then Inbox Zero offers the exact previous action and blocks a default second capture
    When I approve the correction to that previous action
    Then GTD has one corrected action linking both originals and the other decision stays open

  Scenario: An earlier capture without one verifiable current action remains ambiguous
    Given a captured Friday action whose original still has a separate decision
    When a separate Thursday correction appears and I link that original
    And the previous GTD action cannot be matched
    Then the earlier action is ambiguous and a new action requires a deliberate choice
