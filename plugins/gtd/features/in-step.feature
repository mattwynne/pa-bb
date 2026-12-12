@installation
Feature: GTD shows whether it and Obsidian agree
  One read, in the Obsidian view and for agents, lists from GTD's own records every hold with its section, plain
  reason and page; Projects, Areas and people whose note has gone; notes in the Projects, Areas and People folders no
  entity follows; changes still waiting to be written; and scheduled checks that are overdue. It reads nothing from
  Obsidian and changes nothing. Held TODO and Relationships sections say so on their page, as Standards and
  conversations already do.

  Background:
    Given GTD is installed over a vault with one of everything a page shows, with a clock
    And GTD's scheduled checks have run

  Scenario: When everything agrees the view says so, and the agent reads the same
    Then the view says GTD and Obsidian agree, with the time of the last check
    And the Obsidian tab counts nothing
    And the agent tool reads the same as the view

  Scenario: A hold on each section is listed with plain words and its page, and shown on the page
    Given someone edits the Standard, the Relationships table, the conversations and the TODO heading of the notes in Obsidian
    When an agent changes the Standard, a role and a conversation in GTD
    And GTD's scheduled checks have run
    Then the view lists these holds, each with plain words and a link to its page:
      | owner   | part          | reason                |
      | area    | standard      | standard_edited       |
      | project | conversations | conversations_edited  |
      | project | relationships | relationships_edited  |
      | project | todo          | heading_missing       |
    And no words in the view name a category code
    And the Project page says its actions and Relationships table are not updated in Obsidian
    And the Obsidian tab counts 4
    And the agent tool reads the same as the view

  Scenario: A hold leaves the list when Obsidian and GTD agree again
    Given someone renames the TODO heading of the Project note in Obsidian
    And GTD's scheduled checks have run
    And the view lists the TODO hold
    When someone restores the TODO heading of the Project note in Obsidian
    And GTD's scheduled checks have run
    Then the view says GTD and Obsidian agree, with the time of the last check

  Scenario: Notes that have gone and notes GTD does not follow are listed
    The TODO audit lists the Projects folder at most every five minutes; a restart lists it at once.

    Given someone deletes the Project note and the People note in Obsidian
    And someone adds the notes "Projects/Stray idea.md" and "Areas/Garden.md" in Obsidian
    When the GTD plugin restarts
    And GTD's scheduled checks have run
    Then the view lists the Project and the person as gone, each with plain words and a link to its page
    And the view lists these notes as not followed:
      | folder   | name       |
      | projects | Stray idea |
      | areas    | Garden     |
    And the agent tool reads the same as the view

  Scenario: A note an unresolved sync conflict holds is listed as held for it, not as gone, and Obsidian is not asked every minute
    Given Obsidian holds the Project note and the People note in an unresolved sync conflict
    When the GTD plugin restarts
    And GTD's scheduled checks have run
    Then the view lists these holds, each with plain words and a link to its page:
      | owner   | part   | reason   |
      | person  | person | conflict |
      | project | note   | conflict |
    And the view lists nothing as gone
    And the agent tool reads the same as the view
    And Obsidian has been asked about both notes
    When 5 minutes pass with GTD's scheduled checks running
    Then Obsidian was not asked about either note again
    When the sync conflicts are resolved in Obsidian, leaving both notes as they were
    And the GTD plugin restarts
    And GTD's scheduled checks have run
    Then the view says GTD and Obsidian agree, with the time of the last check

  # iCloud's other shape: the note stays where it is, with a conflict copy beside it (Plan 070).
  Scenario: A note with a sync conflict copy beside it is not written onto, is held for the conflict, and is taken in again once the copy is gone
    Given the Project note has an unresolved sync conflict, with the conflict copy beside it
    When an agent adds an action to the Project
    And GTD's scheduled checks have run
    Then GTD has not written to the Project note
    And the view lists these holds, each with plain words and a link to its page:
      | owner   | part | reason   |
      | project | todo | conflict |
    And the view lists nothing as gone
    When the conflict copy is removed in Obsidian, leaving the note as it was
    And GTD's scheduled checks have run
    Then the view says GTD and Obsidian agree, with the time of the last check
    And the Project note lists the new action

  # Obsidian lists a note whose properties it cannot read, and refuses to read it (Plan 070). GTD says so wherever it
  # gives a reason for that note: the one line, and the same code everywhere else (Plan 071).
  Scenario Outline: A note whose properties Obsidian cannot read is held in words that say so, wherever GTD gives a reason for it
    Given someone breaks the properties at the top of the <note> in Obsidian
    And <change>
    When GTD's scheduled checks have run
    Then the view lists these holds, each with plain words and a link to its page:
      | owner   | part   | reason                |
      | <owner> | <part> | properties_unreadable |
    And the view says of the <owner>:
      """
      Obsidian cannot read the properties at the top of the <words>. Open the note in Obsidian and correct them; <until>
      """
    And the view lists nothing as gone
    And the agent tool reads the same as the view
    And the reason GTD gives for the <owner> is properties_unreadable in exactly these places: <places>
    When someone corrects the properties at the top of the <note> in Obsidian
    And GTD's scheduled checks have run
    Then the view says GTD and Obsidian agree, with the time of the last check

    Examples:
      | note         | change                                                    | owner   | part   | words        | places                                        | until                                                                     |
      | Project note | someone ticks "Buy paint" in the Project note in Obsidian | project | note   | project note | actions                                       | GTD leaves the note alone until they can be read, then takes it in again. |
      | Project note | an agent renames the Project                              | project | note   | project note | actions, project lists, catalog status        | GTD leaves the note alone until they can be read, then takes it in again. |
      | Project note | an agent adds an action and a role to the Project         | project | note   | project note | actions, relationships, catalog status        | GTD leaves the note alone until they can be read, then takes it in again. |
      | Project note | an agent unsnoozes a conversation in the Project          | project | note   | project note | actions, conversations, catalog status        | GTD leaves the note alone until they can be read, then takes it in again. |
      | Area note    | an agent renames the Area and changes its Standard        | area    | note   | Area note    | actions, Standard, area lists, catalog status | GTD leaves the note alone until they can be read, then takes it in again. |
      | People note  | nothing else changes                                      | person  | person | People note  | catalog status                                | GTD leaves the note alone until they can be read, then takes it in again. |

  # A sync conflict keeps its own words wherever GTD gives a reason, in whichever order it and the broken properties came.
  Scenario Outline: A note Obsidian cannot read with a conflict copy beside it keeps the conflict, whichever came first
    Given <first>
    And an agent renames the Project
    And GTD's scheduled checks have run
    When <second>
    And GTD's scheduled checks have run
    Then the view holds the project for the sync conflict
    And no place gives properties_unreadable for the project

    Examples:
      | first                                                                         | second                                                                        |
      | someone breaks the properties at the top of the Project note in Obsidian       | the Project note has an unresolved sync conflict, with the conflict copy beside it |
      | the Project note has an unresolved sync conflict, with the conflict copy beside it | someone breaks the properties at the top of the Project note in Obsidian       |

  Scenario: A listing Obsidian could not finish does not change what GTD says of a note it cannot read
    Given someone breaks the properties at the top of the Project note in Obsidian
    And someone ticks "Buy paint" in the Project note in Obsidian
    And someone breaks the properties at the top of the People note in Obsidian
    And GTD's scheduled checks have run
    When Obsidian cannot list its folders completely
    And GTD's scheduled checks have run
    Then the view lists these holds, each with plain words and a link to its page:
      | owner   | part   | reason                |
      | area    | todo   | inventory             |
      | person  | person | properties_unreadable |
      | project | note   | properties_unreadable |

  Scenario: An action ticked in a note Obsidian cannot read is taken in once the note is corrected
    Given someone breaks the properties at the top of the Project note in Obsidian
    And someone ticks "Buy paint" in the Project note in Obsidian
    When GTD's scheduled checks have run
    Then GTD has "Buy paint" still to do
    When someone corrects the properties at the top of the Project note in Obsidian
    And GTD's scheduled checks have run
    Then GTD has "Buy paint" done

  # GTD asks Obsidian about each note missing from its listings, to find any a sync conflict holds. Obsidian refuses a note
  # whose properties it cannot read with the words it gives when it cannot read any; GTD leaves that note out once its
  # folder's listing confirms it, and the check goes on to the rest (Plan 073).
  Scenario Outline: A sync conflict on one lost note is shown as a conflict while another lost note cannot be read, whichever comes first
    Given GTD is installed over a vault with one of everything a page shows and the Projects "Weed the beds" and "Whitewash the wall", with a clock
    And someone breaks the properties at the top of the Project note in Obsidian
    And an agent renames the Project "Paint the fence" to "Paint the old fence"
    And Obsidian holds the note of the Project "<conflicted>" in an unresolved sync conflict
    When GTD's scheduled checks have run
    Then the view holds these notes:
      | name                | reason                |
      | <conflicted>        | conflict              |
      | Paint the old fence | properties_unreadable |
    And the view lists nothing as gone
    And the agent tool reads the same as the view

    Examples:
      | conflicted         | where                      |
      | Weed the beds      | listed before the lost note |
      | Whitewash the wall | listed after the lost note  |

  Scenario: The saved sync conflicts stay across a restart while a lost note cannot be read
    Given GTD is installed over a vault with one of everything a page shows and the Projects "Weed the beds" and "Whitewash the wall", with a clock
    And someone breaks the properties at the top of the Project note in Obsidian
    And an agent renames the Project "Paint the fence" to "Paint the old fence"
    And Obsidian holds the note of the Project "Whitewash the wall" in an unresolved sync conflict
    And GTD's scheduled checks have run
    When the GTD plugin restarts
    Then the view holds "Whitewash the wall" for the sync conflict
    When GTD's scheduled checks have run
    Then the view holds "Whitewash the wall" for the sync conflict

  # A lost note Obsidian cannot read is asked about again each minute, alone, as before Plan 073: a sync conflict on it
  # changes nothing a listing shows. Every other lost note is asked about when the listings change, and hourly.
  Scenario: A lost note Obsidian cannot read is asked about each minute, and a lost note in a sync conflict waits for a change or the hour
    Given GTD is installed over a vault with one of everything a page shows and the Projects "Weed the beds" and "Whitewash the wall", with a clock
    And someone breaks the properties at the top of the Project note in Obsidian
    And an agent renames the Project "Paint the fence" to "Paint the old fence"
    And Obsidian holds the note of the Project "Whitewash the wall" in an unresolved sync conflict
    And GTD's scheduled checks have run
    When GTD's minute runs 5 times
    Then in each of those minutes the check for sync conflicts asked about the Project note once and about "Whitewash the wall" not at all
    When an hour passes with GTD's scheduled checks running
    Then the check for sync conflicts has asked about "Whitewash the wall" again
    When someone corrects the properties at the top of the Project note in Obsidian
    And GTD's scheduled checks have run
    Then the view holds these notes:
      | name               | reason   |
      | Whitewash the wall | conflict |

  Scenario: Obsidian not answering stops the check for sync conflicts, which saves nothing, and the next check finds the conflict
    Given GTD is installed over a vault with one of everything a page shows and the Projects "Weed the beds" and "Whitewash the wall", with a clock
    And someone breaks the properties at the top of the Project note in Obsidian
    And an agent renames the Project "Paint the fence" to "Paint the old fence"
    And GTD's scheduled checks have run
    When Obsidian stops answering reads of whole notes
    And Obsidian holds the note of the Project "Whitewash the wall" in an unresolved sync conflict
    And GTD's scheduled checks have run
    Then the view lists "Whitewash the wall" as gone
    And GTD logged once that the check for sync conflicts stopped because Obsidian did not answer
    When Obsidian answers reads of whole notes again
    And GTD's scheduled checks have run
    Then the view holds "Whitewash the wall" for the sync conflict

  Scenario: A People note Obsidian cannot read is not asked to declare its ID, and gets it at the first run after he corrects it
    Given someone adds the People note "People/Sam New.md" with properties Obsidian cannot read
    When GTD's scheduled checks have run
    And 5 minutes pass with GTD's scheduled checks running
    Then the view holds these notes:
      | name    | reason                |
      | Sam New | properties_unreadable |
    And GTD has neither read "People/Sam New.md" to write to it nor written to it
    When someone corrects the properties of "People/Sam New.md" by removing them
    And GTD's minute runs once
    Then "People/Sam New.md" declares the person's ID

  Scenario: The person page keeps what GTD has of him while his People note cannot be read, and takes in the note once corrected
    Given the People note says he works at "Example Works" and has the bio "Grows tomatoes."
    And GTD has read the People note in the last profile check
    When someone breaks the properties at the top of the People note in Obsidian
    And 6 minutes pass by BB's clock with GTD's scheduled checks running
    Then the person page shows "Example Works" and the bio "Grows tomatoes."
    When someone corrects the properties at the top of the People note in Obsidian by removing them
    And 6 minutes pass by BB's clock with GTD's scheduled checks running
    Then the person page shows no organisation and the bio "Grows tomatoes."

  Scenario: An Area kept as a folder and a child Area are not reported gone
    Given GTD is installed over a vault that also has the Area folder "Areas/Garden" and the note "Areas/Home/Kitchen.md" with a Project filed in it
    And GTD's scheduled checks have run
    Then GTD keeps 3 Areas
    And the view says GTD and Obsidian agree, with the time of the last check

  Scenario: Two People notes naming one person hold that person, and the second note is not followed
    Given someone adds the People note "People/Alex Copy.md" naming Alex's ID in Obsidian
    When GTD's scheduled checks have run
    Then the view lists these holds, each with plain words and a link to its page:
      | owner  | part   | reason         |
      | person | person | duplicate_note |
    And the view lists these notes as not followed:
      | folder | name      |
      | people | Alex Copy |

  Scenario: A change waiting longer than a few passes is counted
    Given Obsidian refuses every call
    When an agent adds an action to the Area
    Then the view says GTD is writing 1 change to Obsidian, waiting no longer than a few passes
    And the Obsidian tab counts nothing
    When 4 minutes pass with GTD's scheduled checks running
    Then the view says 1 change has waited more than a few passes
    And the Obsidian tab counts at least 1

  Scenario: A check that has not finished within three of its intervals is overdue
    When 4 minutes pass without GTD's scheduled checks running
    Then the view does not say GTD and Obsidian agree
    And the view names each minute's check as not finished since its last run
    When GTD's scheduled checks have run
    Then the view says GTD and Obsidian agree, with the time of the last check

  Scenario: A check Obsidian refuses does not count as checked
    Given the view's last check time is noted
    And Obsidian refuses every call
    When 4 minutes pass with GTD's scheduled checks running
    Then the view does not say GTD and Obsidian agree
    And the view names the folder listings and people checks as overdue
    And the view's last check time has not moved

  Scenario: Catalog status reports each job's last run and the TODO audit's rotation
    Then catalog status reports for each scheduled job its last start and finish, coverage, duration and result
    And catalog status reports that the TODO audit reads 2 owner notes, 16 a minute, every 1 minute
    And catalog status names no Project, Area or person

  Scenario: A stored run of a job GTD no longer has is not reported
    Given GTD's record still holds the last run of the request queue job an earlier version had, a day ago
    When the GTD plugin restarts
    And GTD's scheduled checks have run
    Then the view says GTD and Obsidian agree, with the time of the last check
    And the Obsidian tab counts nothing
    And neither the view, the agent tool nor catalog status names that job, and nothing is overdue
    And GTD's record still holds that run, unchanged

  Scenario: The record survives a restart
    When the GTD plugin restarts
    Then catalog status still reports each job's last run

  Scenario: A quiet pass still logs nothing
    When GTD's scheduled checks have run
    Then that pass logged nothing
