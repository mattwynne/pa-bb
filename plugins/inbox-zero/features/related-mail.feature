Feature: Bring verified evidence from a second conversation into one decision

  Scenario: A separately scouted teacher correction corrects the bulletin across folders
    Given a bulletin and a teacher correction in different Fastmail conversations and folders
    When I search for the correction and confirm it belongs to the bulletin decision
    And I approve the corrected action with both original links
    Then each eligible original is archived from its own reviewed folder
