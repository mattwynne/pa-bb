@installation
Feature: A bio that was not saved keeps the text he edited
  On a person's page the owner drafts a bio from public sources, edits it, and saves it into the People note. When
  Obsidian does not save it and saving the same draft again could work, he saves it again. Otherwise his text stays for him
  to copy. Every save carries the version of the note the bio was drafted from, so a bio is never written twice.

  Background:
    Given an installation with the People note "Alex Example"

  Scenario: A bio Obsidian is too busy to save is saved, word for word, when he saves it again
    Given he has drafted a bio for "Alex Example" and edited it to "Alex paints fences in Example Town."
    When he saves the bio and Obsidian is busy
    Then he is told "Obsidian is busy, so the bio was not saved. Save it again in a moment."
    When he saves the bio again
    Then he is told "Bio saved in Obsidian."
    And the Bio section of the People note "Alex Example" holds "Alex paints fences in Example Town."
    And Obsidian was asked to save the bio 2 times, each at the version the bio was drafted from

  Scenario: A bio that could not be sent is saved when he saves it again
    Given he has drafted a bio for "Alex Example" and edited it to "Alex paints fences in Example Town."
    When GTD's vault setting names no vault
    And he saves the bio
    Then he is told "Could not save the bio. Check the People note in Obsidian, then save again."
    And Obsidian was asked to save the bio 0 times, each at the version the bio was drafted from
    When GTD's vault setting names the vault again
    And he saves the bio again
    Then he is told "Bio saved in Obsidian."
    And the Bio section of the People note "Alex Example" holds "Alex paints fences in Example Town."

  Scenario: A bio refused because the People note changed cannot be saved again, and nothing is written
    Given he has drafted a bio for "Alex Example" and edited it to "Alex paints fences in Example Town."
    When someone edits the People note "Alex Example" in Obsidian
    And he saves the bio
    Then he is told "The People note changed. Draft a new bio to review the current note. Your text is still here to copy."
    And he is not offered to save it again
    When he saves the bio again
    Then he is told "This draft expired. Draft a new bio. Your text is still here to copy."
    And Obsidian was asked to save the bio 1 times, each at the version the bio was drafted from
    And the People note "Alex Example" has no Bio section

  Scenario: An unconfirmed bio save cannot be saved again, and Obsidian was asked once
    Given he has drafted a bio for "Alex Example" and edited it to "Alex paints fences in Example Town."
    When he saves the bio and Obsidian does not confirm it
    Then he is told the save is unconfirmed, with its receipt
    And he is not offered to save it again
    When he saves the bio again
    Then he is told "This draft expired. Draft a new bio. Your text is still here to copy."
    And Obsidian was asked to save the bio 1 times, each at the version the bio was drafted from

  Scenario: Saving again more than 15 minutes after drafting, within 15 minutes of the failed save, saves
    Given he has drafted a bio for "Alex Example" and edited it to "Alex paints fences in Example Town."
    When 14 minutes pass
    And he saves the bio and Obsidian is busy
    And 14 minutes pass
    And he saves the bio again
    Then he is told "Bio saved in Obsidian."
    And the Bio section of the People note "Alex Example" holds "Alex paints fences in Example Town."

  Scenario: A save after one that reached the note is refused and writes nothing
    Given he has drafted a bio for "Alex Example" and edited it to "Alex paints fences in Example Town."
    When he saves the bio and Obsidian writes it but its answer is lost
    Then he is told the save is unconfirmed, with its receipt
    When he saves the bio again
    Then he is told "This draft expired. Draft a new bio. Your text is still here to copy."
    And Obsidian was asked to save the bio 1 times, each at the version the bio was drafted from
    And the Bio section of the People note "Alex Example" holds "Alex paints fences in Example Town." once
