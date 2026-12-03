Feature: Bring verified evidence from a second conversation into one decision

  Scenario: A separately scouted teacher correction corrects the bulletin across folders
    Given a bulletin and a teacher correction in different Fastmail conversations and folders
    When I search for the correction and confirm it belongs to the bulletin decision
    And I approve the corrected action with both original links
    Then each eligible original is archived from its own reviewed folder

  Scenario: A linked original with incomplete scouting has a direct review path after restart
    Given a bulletin and a linked candidate whose own folder has not been reviewed
    When I search for the correction and confirm it belongs to the bulletin decision
    And I restart with the related original still waiting for review
    Then the original has a review path to its exact Fastmail folder
    When I review the held original in its exact folder
    Then the held original shows completed scouting in that folder
