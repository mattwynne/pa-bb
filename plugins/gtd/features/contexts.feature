@installation
Feature: GTD shows the Contexts and the Area picker from its own copies
  The Contexts folder is the source of the Contexts and their colours, and the Areas folder the source of the notes a
  Project can be filed in. GTD copies both on each scheduled pass and shows the copies, with Obsidian offline. A listing
  that is not complete changes nothing.

  Background:
    Given an installation with the Contexts "Errands" in orange and "Deep Work" with no colour, and the Area "Home" with a folder

  Scenario: The Contexts and the Area picker are the same with Obsidian offline
    Given the panel and the agent have listed the Contexts and the Area picker
    When Obsidian is not connected
    Then the panel and the agent list the same Contexts and Area picker

  Scenario: A Context added, recoloured or removed shows after the next scheduled pass
    When someone adds the Context "Phone", colours "Deep Work" purple and removes "Errands" in Obsidian
    Then the Contexts are still "Deep Work" and "Errands"
    When the scheduled pass runs
    Then the Contexts are "Deep Work" in purple and "Phone"

  Scenario: An incomplete listing changes nothing
    Given the vault cannot be listed completely
    When someone adds the Context "Phone", colours "Deep Work" purple and removes "Errands" in Obsidian
    And someone adds the note "Areas/Home/Garden.md" in Obsidian
    And the scheduled pass runs
    Then the Contexts are still "Deep Work" and "Errands"
    And the Area picker does not offer "Areas/Home/Garden.md"

  Scenario: An Action naming a Context with no note still shows
    When an agent adds the Action "Call the plumber [[Contexts/Phone]]" to the Area "Home"
    Then the Area "Home" lists "Call the plumber [[Contexts/Phone]]" in GTD
    And the Contexts are still "Deep Work" and "Errands"

  Scenario: A new note under an Area folder is offered after the next pass, and a Project can be filed in it
    When someone adds the note "Areas/Home/Garden.md" in Obsidian
    Then the Area picker does not offer "Areas/Home/Garden.md"
    And filing the Project "Paint the fence" in "Areas/Home/Garden.md" is refused
    When the scheduled pass runs
    Then the Area picker offers "Areas/Home/Garden.md"
    When an agent files the Project "Paint the fence" in "Areas/Home/Garden.md"
    Then "Garden" is a child Area of "Home" with "Paint the fence" filed in it
    And the Standard of "Garden" says GTD has not read its note yet, on the page and to the agent
    When the scheduled pass runs
    Then the Standard of "Garden" is empty on the page and to the agent
