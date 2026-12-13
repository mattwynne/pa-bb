@installation
Feature: GTD shows the Contexts and the Area list from its own copies
  The Contexts folder is the source of the Contexts and their colours, and the Areas folder the source of the top-level Areas. GTD copies both on each scheduled pass and shows the copies, with Obsidian offline. A listing
  that is not complete changes nothing.

  Background:
    Given an installation with the Contexts "Errands" in orange and "Deep Work" with no colour, and the Area "Home" with a folder

  Scenario: The Contexts and the Area list are the same with Obsidian offline
    Given the panel and the agent have listed the Contexts and the Area list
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
    And the Area list does not offer "Areas/Home/Garden.md"

  Scenario: An Action naming a Context with no note still shows
    When an agent adds the Action "Call the plumber [[Contexts/Phone]]" to the Area "Home"
    Then the Area "Home" lists "Call the plumber [[Contexts/Phone]]" in GTD
    And the Contexts are still "Deep Work" and "Errands"

  Scenario: A supporting note cannot become an Area
    When someone adds the note "Areas/Home/Garden.md" in Obsidian
    And the scheduled pass runs
    Then the Area list does not offer "Areas/Home/Garden.md"
    And filing the Project "Paint the fence" in "Areas/Home/Garden.md" is refused
