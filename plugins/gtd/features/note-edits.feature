@installation
Feature: An Area or defer date typed into a Project note is taken in
  When the owner changes a Project's Area or defer date in its note, GTD takes the change in on its next look at the
  note, so he can reorganise from either place. GTD never guesses an Area, never overwrites a note edit it has not taken
  in, and says in the out-of-step view what it could not take in and what clears it. GTD cannot see when a note was
  edited, so when both sides changed the same thing, "later" is the order in which the changes reached GTD.

  Background:
    Given today is 11 December 2026
    And GTD keeps these Projects, each with its note:
      | Project                | Status   | Areas   | Defer until |
      | Replace the dishwasher | Active   | Kitchen |             |
      | Book summer camp       | Deferred | Family  | 2027-03-01  |
      | Learn the ukulele      | Someday  |         |             |
      | Paint the shed         | Done     | Garden  |             |
    And GTD also keeps the Area "Budget"

  Rule: The Area in the note files the Project

    Scenario: Changing the Area in the note files the Project there, and the note stays as typed
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Budget"
      And its note still says "[[Budget]]"

    Scenario: Adding a second Area files the Project under both
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Kitchen]]" and "[[Budget]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen" and "Budget"

    Scenario: Deleting the Area leaves the Project with no Area
      When the owner deletes the Area from "Replace the dishwasher"'s note
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under no Area

    Scenario: A child Area is named like any other
      Given the Area "Kitchen" has the child Area "Appliances"
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Appliances]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Appliances"

    Scenario Outline: Writing the same Area another way is not an edit
      When the owner changes the Area in "Replace the dishwasher"'s note to <same Area>
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And GTD took nothing in and wrote nothing to the note
      When an agent renames "Replace the dishwasher" to "Replace the old dishwasher"
      Then its note still says <same Area>

      Examples:
        | same Area                    |
        | "Kitchen"                    |
        | "[[Kitchen]]"                |
        | the list of "Areas/Kitchen.md" |

  Rule: A note whose properties Obsidian cannot read is held, not guessed at

    # Obsidian's Properties panel quotes a link. Typed bare in the note's source, YAML reads it as a list inside a list,
    # and the Obsidian plugin refuses the note (Plan 070).
    Scenario: An Area typed as a bare link in the note's source holds the note until it is corrected
      When the owner types the Area into "Replace the dishwasher"'s note source as a bare link, [[Budget]], without quotes
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And GTD took nothing in from the note
      And the out-of-step view says of "Replace the dishwasher":
        """
        Obsidian cannot read the properties at the top of the project note. Open the note in Obsidian and correct them; GTD leaves the note alone until they can be read, then takes it in again.
        """
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Budget"
      And the out-of-step view shows nothing for "Replace the dishwasher"

    # GTD records a change it cannot write to an unreadable note as if the note had gone (Plan 071). It still makes no
    # second note for the Project while it waits, and writes the change once the note is corrected.
    Scenario Outline: A change GTD makes while the note cannot be read waits, and GTD makes no second note
      When the owner types the Area into "Replace the dishwasher"'s note source as a bare link, [[Budget]], without quotes
      And GTD has looked at the note
      And while the note cannot be read, an agent <change>
      And GTD has looked at the note every minute for five minutes
      Then GTD made no second note for "Replace the dishwasher"
      And GTD's change to "Replace the dishwasher" is waiting
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Kitchen]]"
      And GTD has looked at the note every minute for five minutes
      Then GTD made no second note for "Replace the dishwasher"
      And GTD's change to "Replace the dishwasher" is written
      And the out-of-step view shows nothing for "Replace the dishwasher"

      Examples:
        | change                                                       |
        | renames "Replace the dishwasher" to "Replace the old dishwasher" |
        | moves "Replace the dishwasher" to Someday                    |
        | files "Replace the dishwasher" under "Budget"                |

  Rule: An Area GTD cannot match is never guessed

    Scenario: A misspelt Area leaves the Project where it was, and the view says what clears it
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Kitchne]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And the out-of-step view says of "Replace the dishwasher":
        """
        The project note names an Area GTD does not have. GTD keeps the project filed where it is and leaves the note's Areas as they are until the Area is corrected in Obsidian or the project is filed in GTD.
        """
      When an agent renames "Replace the dishwasher" to "Replace the old dishwasher"
      Then its note still says "[[Kitchne]]"

    Scenario: Correcting the misspelling files the Project and clears the notice
      Given the owner changed the Area in "Replace the dishwasher"'s note to "[[Kitchne]]" and GTD has looked at it
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Budget"
      And the out-of-step view shows nothing for "Replace the dishwasher"

    Scenario: Putting the Area back to what GTD has clears the notice
      Given the owner changed the Area in "Replace the dishwasher"'s note to "[[Kitchne]]" and GTD has looked at it
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Kitchen]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And the out-of-step view shows nothing for "Replace the dishwasher"

    # While the properties cannot be read, the note shows one hold; the hold GTD recorded is untouched and shows again
    # once they can be read (Plan 071).
    Scenario: The hold for a misspelt Area waits behind a note Obsidian cannot read, and shows again once the note is corrected
      Given the owner changed the Area in "Replace the dishwasher"'s note to "[[Kitchne]]" and GTD has looked at it
      When the owner types the Area into "Replace the dishwasher"'s note source as a bare link, [[Kitchne]], without quotes
      And GTD has looked at the note
      Then the out-of-step view says of "Replace the dishwasher":
        """
        Obsidian cannot read the properties at the top of the project note. Open the note in Obsidian and correct them; GTD leaves the note alone until they can be read, then takes it in again.
        """
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Kitchne]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And the out-of-step view says of "Replace the dishwasher" that the note names an Area GTD does not have

    Scenario Outline: A name that does not match an Area exactly is not matched
      Given the Area "Kitchen" keeps the note "Recipes" in its folder
      When the owner changes the Area in "Replace the dishwasher"'s note to "<typed>"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And the out-of-step view says of "Replace the dishwasher" that the note names an Area GTD does not have

      Examples:
        | typed       |
        | [[Kitch]]   |
        | [[Recipes]] |

  Rule: The defer date in the note is the date GTD wakes the Project

    Scenario: Moving the date wakes the Project on the new date
      When the owner changes the defer date in "Book summer camp"'s note to 2027-02-01
      And GTD has looked at the note
      Then "Book summer camp" is Deferred until 2027-02-01
      When it is 1 February 2027
      Then "Book summer camp" is Active

    Scenario: A date typed into an Active Project's note defers it
      When the owner changes the defer date in "Replace the dishwasher"'s note to 2027-01-15
      And GTD has looked at the note
      Then "Replace the dishwasher" is Deferred until 2027-01-15
      And its note is in the "Deferred" folder

    Scenario: Deleting the date from a Deferred Project's note makes it Active now
      When the owner deletes the defer date from "Book summer camp"'s note
      And GTD has looked at the note
      Then "Book summer camp" is Active
      And its note is in the "Active" folder

    Scenario: Moving a Deferred Project's date to today wakes it now
      When the owner changes the defer date in "Book summer camp"'s note to 2026-12-11
      And GTD has looked at the note
      Then "Book summer camp" is Active
      And its note is in the "Active" folder with no defer date

    Scenario: A date that cannot be read keeps GTD's date
      When the owner changes the defer date in "Book summer camp"'s note to "next spring"
      And GTD has looked at the note
      Then "Book summer camp" is Deferred until 2027-03-01
      And the out-of-step view says of "Book summer camp":
        """
        GTD cannot read the defer date in the project note as a date. GTD keeps its own and leaves the note's date as it is until the date is corrected in Obsidian or the project is deferred in GTD.
        """
      And its note still says "next spring"

    Scenario: A date that has already passed leaves an Active Project Active
      When the owner changes the defer date in "Replace the dishwasher"'s note to 2026-12-01
      And GTD has looked at the note
      Then "Replace the dishwasher" is Active
      And the out-of-step view says of "Replace the dishwasher":
        """
        The defer date in the project note has already passed, so GTD leaves the project Active. GTD leaves the note's date as it is until the date is changed in Obsidian or the project is deferred in GTD.
        """

    Scenario Outline: A date typed into a Someday or Done Project's note does not change its status
      When the owner changes the defer date in "<Project>"'s note to 2027-01-15
      And GTD has looked at the note
      Then "<Project>" is <Status>
      And the out-of-step view says of "<Project>":
        """
        The project note has a defer date, but the project is Someday or Done in GTD, and a date does not change that. GTD leaves the note's date as it is until it is removed in Obsidian or the project's status is changed in GTD.
        """

      Examples:
        | Project           | Status  |
        | Learn the ukulele | Someday |
        | Paint the shed    | Done    |

  Rule: GTD takes an edit in within the minute after Obsidian lists it

    Scenario: Edits to notes anywhere in a long list are each taken in at the next minute's look
      Given GTD keeps 40 more Projects, each with its note
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And GTD looks once
      Then "Replace the dishwasher" is filed under "Budget"
      When the owner changes the defer date in "Book summer camp"'s note to 2027-02-01
      And GTD looks once
      Then "Book summer camp" is Deferred until 2027-02-01
      When the owner changes the Area in "Paint the shed"'s note to "[[Kitchen]]"
      And GTD looks once
      Then "Paint the shed" is filed under "Kitchen"
      When the owner changes the Area in "Learn the ukulele"'s note to "[[Family]]"
      And GTD looks once
      Then "Learn the ukulele" is filed under "Family"

  Rule: GTD never overwrites a note edit it has not taken in

    Scenario Outline: An Area edited in the note survives another change GTD makes before it looks
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And before GTD looks at the note, an agent <changes the Project>
      Then its note still says "[[Budget]]"
      When GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Budget"
      And its note still says "[[Budget]]"

      Examples:
        | changes the Project                                              |
        | renames "Replace the dishwasher" to "Replace the old dishwasher" |
        | moves "Replace the dishwasher" to Someday                        |
        | defers "Replace the dishwasher" until 2027-04-01                 |

    Scenario Outline: A defer date edited in the note survives another change GTD makes before it looks
      When the owner changes the defer date in "Book summer camp"'s note to 2027-02-01
      And before GTD looks at the note, an agent <changes the Project>
      Then its note still says 2027-02-01
      When GTD has looked at the note
      Then "Book summer camp" is Deferred until 2027-02-01

      Examples:
        | changes the Project                                 |
        | renames "Book summer camp" to "Book the summer camp" |
        | files "Book summer camp" under "Budget"              |

    Scenario: What GTD itself writes to the note is not taken back as an edit
      When an agent files "Replace the dishwasher" under "Budget"
      And an agent defers "Replace the dishwasher" until 2027-04-01
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Budget"
      And "Replace the dishwasher" is Deferred until 2027-04-01
      And GTD took nothing in from the note
      And the out-of-step view shows nothing for "Replace the dishwasher"

  Rule: When the note and GTD both change the same thing, the change that reached GTD later wins

    Scenario: An Area filed in GTD after the note was edited stands in GTD and in the note
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And before GTD looks at the note, an agent files "Replace the dishwasher" under "Garden"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Garden"
      And its note says "Areas/Garden.md"
      And GTD logged one dropped Area edit, with no names

    Scenario: A note edited after GTD's change, which GTD could not yet write, stands in GTD and in the note
      Given Obsidian refuses to save note properties
      And an agent files "Replace the dishwasher" under "Garden"
      And GTD has looked at the note
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And Obsidian saves note properties again
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Budget"
      And its note still says "[[Budget]]"

    Scenario: A change GTD had not yet written when it started taking in note edits is still written
      Given Obsidian refuses to save note properties
      And an agent files "Replace the dishwasher" under "Garden"
      And GTD has looked at the note
      And GTD started taking in note edits
      When Obsidian saves note properties again
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Garden"
      And its note says "Areas/Garden.md"
      And the out-of-step view shows nothing for "Replace the dishwasher"
      And the out-of-step view lists no replaced edit for "Replace the dishwasher"

  Rule: A value GTD replaced, back in the note, is held in case it is an old copy of the note

    Background:
      Given an agent files "Replace the dishwasher" under "Garden"
      And GTD has looked at the note

    Scenario: The Area GTD replaced, back in the note, is held and GTD is unchanged
      When the owner changes the Area in "Replace the dishwasher"'s note to "Areas/Kitchen.md"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Garden"
      And its note still says "Areas/Kitchen.md"
      And the out-of-step view says of "Replace the dishwasher":
        """
        The Areas in the project note are back to what they were before GTD last filed the project, which may be an old copy of the note. GTD keeps the project filed where it is and leaves the note's Areas as they are until the project is filed the same way in GTD, if that is what is meant, or the Areas are changed in Obsidian.
        """

    Scenario: Filing the Project the same way in GTD clears the notice, and the note is in step
      Given the owner changed the Area in "Replace the dishwasher"'s note to "Areas/Kitchen.md" and GTD has looked at it
      When an agent files "Replace the dishwasher" under "Kitchen"
      Then "Replace the dishwasher" is filed under "Kitchen"
      And its note says "Areas/Kitchen.md"
      And the out-of-step view shows nothing for "Replace the dishwasher"

    Scenario: A different Area typed afterwards is taken in
      Given the owner changed the Area in "Replace the dishwasher"'s note to "Areas/Kitchen.md" and GTD has looked at it
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Budget"
      And its note still says "[[Budget]]"
      And the out-of-step view shows nothing for "Replace the dishwasher"

    Scenario: The defer date GTD replaced, back in the note, is held and GTD is unchanged
      Given an agent defers "Book summer camp" until 2027-04-01
      And GTD has looked at the note
      When the owner changes the defer date in "Book summer camp"'s note to 2027-03-01
      And GTD has looked at the note
      Then "Book summer camp" is Deferred until 2027-04-01
      And its note still says 2027-03-01
      And the out-of-step view says of "Book summer camp":
        """
        The defer date in the project note is back to the date GTD replaced when it last changed it, which may be an old copy of the note. GTD keeps its own and leaves the note's date as it is until the project is deferred to that date in GTD, if that is what is meant, or the date is changed in Obsidian.
        """

    Scenario: Deleting a date GTD added to the note wakes the Project, as any deleted date does
      Given an agent defers "Replace the dishwasher" until 2027-04-01
      And GTD has looked at the note
      When the owner deletes the defer date from "Replace the dishwasher"'s note
      And GTD has looked at the note
      Then "Replace the dishwasher" is Active
      And the out-of-step view shows nothing for "Replace the dishwasher"

  Rule: A difference from before GTD took in note edits waits until one side changes it

    Background:
      Given "Replace the dishwasher"'s note already named "[[Budget]]" when GTD started taking in note edits

    Scenario: The difference is shown and not taken in, and GTD's other changes leave it as it is
      When GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And the out-of-step view says of "Replace the dishwasher":
        """
        The Areas in the project note differed from GTD's before GTD took in edits from Obsidian. GTD keeps its own and leaves the note's Areas as they are until they are changed in Obsidian or the project is filed in GTD.
        """
      When an agent renames "Replace the dishwasher" to "Replace the old dishwasher"
      Then its note still says "[[Budget]]"

    Scenario: Changing that Area in the note afterwards is taken in
      Given GTD has looked at the note
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Garden]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Garden"
      And the out-of-step view shows nothing for "Replace the dishwasher"

    Scenario: Filing the Project in GTD afterwards writes GTD's Area to the note
      Given GTD has looked at the note
      When an agent files "Replace the dishwasher" under "Garden"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Garden"
      And its note says "Areas/Garden.md"
      And the out-of-step view shows nothing for "Replace the dishwasher"

  Rule: A link to an Area note renamed in Obsidian still names that Area

    Scenario Outline: Renaming "Kitchen" to "Cooking" in Obsidian raises no notice, whichever note GTD reads first
      Given "Replace the dishwasher"'s note links to its Area as "[[Kitchen]]"
      When the owner renames the Area note "Kitchen" to "Cooking" in Obsidian, which changes the link to "[[Cooking]]"
      And GTD reads <first> before the other
      And GTD has looked at the note
      Then the out-of-step view shows nothing for "Replace the dishwasher"
      And "Replace the dishwasher" is filed under "Kitchen"
      And its note says "Areas/Kitchen.md"
      And GTD logged rewriting one stale link, with no names

      Examples:
        | first                              |
        | "Replace the dishwasher"'s note    |
        | the Area note                      |

    Scenario: A Project note the owner also edited keeps his addition
      Given "Replace the dishwasher"'s note links to its Area as "[[Kitchen]]"
      When the owner renames the Area note "Kitchen" to "Cooking" in Obsidian, which changes the link to "[[Cooking]]"
      And the owner changes the Area in "Replace the dishwasher"'s note to "[[Cooking]]" and "[[Budget]]"
      And GTD reads the Area note before the other
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen" and "Budget"
      And its note says "Areas/Kitchen.md" and "Areas/Budget.md"

    Scenario: A name an Area once had, which another Area has now, names the Area that has it now
      Given the Area "Garden" was renamed in GTD from "Yard"
      And the Area "Family" has the child Area "Yard"
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Yard]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Yard"

    Scenario: A name only another Area once had does not file the Project there
      Given the Area "Garden" was renamed in GTD from "Yard"
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Yard]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And the out-of-step view says of "Replace the dishwasher" that the note names an Area GTD does not have

  Rule: An edit GTD's own later change replaced is listed for seven days

    Scenario: A replaced Area is listed with what was typed and when, and GTD and Obsidian still agree
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And before GTD looks at the note, an agent files "Replace the dishwasher" under "Garden"
      And GTD has looked at the note
      Then the out-of-step view lists the Areas typed in "Replace the dishwasher"'s note, "Budget", as replaced today, saying:
        """
        GTD replaced the Areas in the project note, Budget, because its own change came later. To keep them, file the project under them in GTD.
        """
      And GTD and Obsidian still agree

    Scenario: A replaced defer date is listed with what was typed and when
      When the owner changes the defer date in "Book summer camp"'s note to 2027-05-01
      And before GTD looks at the note, an agent defers "Book summer camp" until 2027-04-01
      And GTD has looked at the note
      Then the out-of-step view lists the defer date typed in "Book summer camp"'s note, "2027-05-01", as replaced today, saying:
        """
        GTD replaced the defer date in the project note, 2027-05-01, because its own change came later. To keep it, defer the project to that date in GTD.
        """

    Scenario: The entry clears itself after seven days
      Given GTD replaced the Area typed in "Replace the dishwasher"'s note
      When 6 days pass
      Then the out-of-step view lists a replaced edit for "Replace the dishwasher"
      When 2 more days pass
      Then the out-of-step view lists no replaced edit for "Replace the dishwasher"

    Scenario: The entry clears when the Area is changed again in the note
      Given GTD replaced the Area typed in "Replace the dishwasher"'s note
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Kitchen]]"
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Kitchen"
      And the out-of-step view lists no replaced edit for "Replace the dishwasher"

    Scenario: The entry clears when the Area is changed again in GTD
      Given GTD replaced the Area typed in "Replace the dishwasher"'s note
      When an agent files "Replace the dishwasher" under "Budget"
      Then the out-of-step view lists no replaced edit for "Replace the dishwasher"

    Scenario: A restart keeps the entry
      Given GTD replaced the Area typed in "Replace the dishwasher"'s note
      When the GTD plugin restarts
      Then the out-of-step view lists a replaced edit for "Replace the dishwasher"

    Scenario: Nothing is listed when the note's edit won
      Given Obsidian refuses to save note properties
      And an agent files "Replace the dishwasher" under "Garden"
      And GTD has looked at the note
      When the owner changes the Area in "Replace the dishwasher"'s note to "[[Budget]]"
      And Obsidian saves note properties again
      And GTD has looked at the note
      Then "Replace the dishwasher" is filed under "Budget"
      And the out-of-step view lists no replaced edit for "Replace the dishwasher"
