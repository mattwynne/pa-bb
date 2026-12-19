Feature: A discovered Topic has fresh evidence for Approval

  Scenario: A prepared Plan with a Topic cannot be approved when Fastmail is unavailable
    Given a discovered venue Topic is Ready to review
    And Fastmail can't be reached
    When the owner opens the venue Topic
    Then the Plan keeps its exact archive scope and waits for a verified read
