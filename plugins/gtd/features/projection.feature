Feature: Obsidian shows what GTD decided
  The projection makes the vault match the catalog. It never changes the catalog.

  Background:
    Given a GTD catalog connected to a vault
    And the Active Project "Paint the fence" with a note and a companion folder

  Scenario: A status change moves the note
    When I mark "Paint the fence" Done
    Then its note and companion folder are in the Done folder
    And the rest of the note is unchanged

  Scenario: A new Project gets a note
    When I create the Project "Fix the gate" in "Home"
    Then the Active folder has a note "Fix the gate" linked to "Home"

  Scenario: A rename renames the note
    When I rename "Paint the fence" to "Paint the back fence"
    Then its note and companion folder carry the new name
    And links to the Project still resolve

  Scenario: Deferral and Areas appear in the note
    When I defer "Paint the fence" until 2027-03-01 and assign it to "Work"
    Then its note is in the Deferred folder with that date and a link to "Work"

  Scenario: Obsidian catches up after being away
    Given Obsidian is not connected
    And I mark "Paint the fence" Done and then reopen it
    When Obsidian is connected again
    Then its note is in the Active folder

  Scenario: An interrupted move is finished later
    Given a move to Done stopped after the note moved and before its companion folder did
    When the projection runs again
    Then both the note and the companion folder are in the Done folder

  Scenario: Running the projection twice changes nothing the second time
    Given the projection has brought the vault up to date
    When the projection runs again
    Then nothing in the vault changes

  Scenario: A projection failure never undoes a GTD change
    Given Obsidian refuses to move the note
    When I mark "Paint the fence" Done
    Then the Project is Done in GTD
    And GTD shows that Obsidian is not yet updated for it

  Scenario: A note with an unresolved sync conflict says why it is not updated
    Given the note has an unresolved sync conflict in Obsidian
    When I mark "Paint the fence" Done
    Then the Project is Done in GTD
    And GTD shows that Obsidian is not yet updated for it because of the sync conflict

  Scenario: The projection alone never reads a change back from Obsidian
    When someone moves the note into the Done folder in Obsidian
    Then "Paint the fence" is still Active in GTD

  Scenario: A note that has gone missing is not recreated
    Given someone deletes the note for "Paint the fence" in Obsidian
    When I rename "Paint the fence" to "Paint the back fence"
    Then no note is created for it
    And GTD shows that Obsidian is not yet updated for "Paint the back fence" because its note is missing

  Scenario: A name that links to another Project is not reused for a note
    Given the Project "Fix the gate" was once called "Mend the gate"
    When I rename "Paint the fence" to "Mend the gate"
    Then the note for "Mend the gate" keeps its old name
    And GTD shows that Obsidian is not yet updated for "Mend the gate" because the name is taken

  Scenario: Changing only letter case renames the note
    When I rename "Paint the fence" to "Paint The Fence"
    Then its note and companion folder are called "Paint The Fence"

  Scenario: Renaming an Area renames its note and companion folder, and its Projects link to the new name
    Given GTD has imported the Areas and "Home" has a companion folder
    When I rename the Area "Home" to "House"
    Then the Area note and companion folder are called "House"
    And the note for "Paint the fence" links to "Areas/House.md"

  Scenario: A child Area follows its parent's companion folder
    Given GTD has imported the Areas and "Home" has a companion folder
    And the nested note "Areas/Home/Garden.md"
    And I file "Paint the fence" in the nested note "Areas/Home/Garden.md"
    When I rename the Area "Home" to "House"
    Then the note for "Paint the fence" links to "Areas/House/Garden.md"
    And "Areas/Home/Garden.md" still refers to the Area "Garden"

  Scenario: Filing a Project in a nested note links it there and creates no note
    Given GTD has imported the Areas and "Home" has a companion folder
    And the nested note "Areas/Home/Garden.md"
    When I file "Paint the fence" in the nested note "Areas/Home/Garden.md"
    Then the note for "Paint the fence" links to "Areas/Home/Garden.md"
    And no note was created

  Scenario: An Area note that has gone missing is not recreated
    Given GTD has imported the Areas and "Home" has a companion folder
    And someone deletes the note for the Area "Home" in Obsidian
    When I rename the Area "Home" to "House"
    Then no note is created for it
    And GTD shows that Obsidian is not yet updated for the Area "House" because its note is missing

  Scenario: A role change appears in the note's Relationships table
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      """
    And GTD has imported People and roles
    When I give "Sam Example" the role "Owner" on the Project "Paint the fence"
    Then the note for "Paint the fence" has this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      | [[People/Sam Example]] | Owner |
      """
    And the rest of the note for "Paint the fence" is unchanged

  Scenario: Rows keep the link text they had
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | :--- | ---: |
      | [[People/Alex Example\|Alex]] | Painter |
      |[[People/Sam Example]]|Owner|
      """
    And GTD has imported People and roles
    When I give "Alex Example" the role "Lead painter" on the Project "Paint the fence"
    Then the note for "Paint the fence" has this Relationships table:
      """
      | Person | Role |
      | :--- | ---: |
      | [[People/Alex Example\|Alex]] | Lead painter |
      |[[People/Sam Example]]|Owner|
      """

  Scenario: A note with no Relationships section gets one when its first role is added
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    Then the note for "Paint the fence" has this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      """

  Scenario: A new Project's first role fills the empty table GTD wrote into its note
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    And I create the Project "Fix the gate" in "Home"
    When I give "Alex Example" the role "Builder" on the Project "Fix the gate"
    Then the note for "Fix the gate" has this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Builder |
      """

  Scenario: A table edited in Obsidian is left alone and the note waits
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      """
    And GTD has imported People and roles
    And someone adds the row "| [[People/Sam Example]] | Neighbour |" to the table for "Paint the fence" in Obsidian
    When I give "Sam Example" the role "Owner" on the Project "Paint the fence"
    Then the note for "Paint the fence" still has the row "| [[People/Sam Example]] | Neighbour |"
    And GTD shows that Obsidian is not yet updated for the roles on "Paint the fence" because relationships_edited
    And the Project "Paint the fence" lists "Alex Example" as "Painter" and "Sam Example" as "Owner"

  Scenario: A table Obsidian already shows as GTD decided settles without a write
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example]] | Painter |
      """
    And GTD has imported People and roles
    And someone adds the row "| [[People/Sam Example]] | Owner |" to the table for "Paint the fence" in Obsidian
    When I give "Sam Example" the role "Owner" on the Project "Paint the fence"
    Then nothing more was written to the vault and nothing waits

  Scenario: A missing note is not recreated for a role change
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    And someone deletes the note for "Paint the fence" in Obsidian
    When I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    Then no note is created for it
    And GTD shows that Obsidian is not yet updated for the roles on "Paint the fence" because note_missing

  Scenario: Running the role projection twice changes nothing the second time
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    And I give "Alex Example" the role "Painter" on the Project "Paint the fence"
    And the projection has brought the vault up to date
    When the projection runs again
    Then nothing in the vault changes

  Scenario: The import writes nothing, then the first projection writes only each People note's ID
    Given the People notes "Alex Example" and "Sam Example"
    And the People note "Alex Example" has the contact_id "contact-1"
    When GTD imports People and roles
    Then nothing was written to the vault
    And "Alex Example" stands for the contact "contact-1" and "Sam Example" for no contact
    When the projection runs
    Then each People note declares its Person ID and is otherwise unchanged
    And nothing else in the vault changed
    When the projection runs again
    Then nothing in the vault changes

  Scenario: A People note GTD sees for the first time becomes a Person with its contact and gets its ID
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    And someone adds the People note "Jo Example" with the contact_id "contact-2" in Obsidian
    When the projection runs
    Then "Jo Example" is a Person standing for the contact "contact-2", and their note declares their ID and nothing else changed

  Scenario Outline: A People note renamed in Obsidian is followed by the ID it declares and keeps its roles
    Given the People notes "Alex Example" and "Sam Example"
    And the note for "Paint the fence" starts with this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Example\|Alex]] | Painter |
      """
    And GTD has imported People and roles
    When someone renames the People note "Alex Example" to "Alex Sample" in Obsidian <links>
    And the projection runs
    Then the Project "Paint the fence" lists "Alex Sample" as "Painter"
    And "Alex Sample" is found by the path "People/Alex Sample.md" and still by "People/Alex Example.md"
    And the journal records that GTD followed the note once
    And the note for "Paint the fence" has this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Sample\|Alex]] | Painter |
      """
    And <written> written to the vault and nothing waits
    When I give "Sam Example" the role "Owner" on the Project "Paint the fence"
    Then the note for "Paint the fence" has this Relationships table:
      """
      | Person | Role |
      | --- | --- |
      | [[People/Alex Sample\|Alex]] | Painter |
      | [[People/Sam Example]] | Owner |
      """

    Examples:
      | links                       | written           |
      | and updates the links to it | nothing more was  |
      | without updating links      | one table was     |

  Scenario: A People note renamed only in case is the same note
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    When someone renames the People note "Alex Example" to "Alex example" in Obsidian without updating links
    And the projection runs
    Then "Alex example" is found by the path "People/Alex example.md" and still by "People/Alex Example.md"
    And the journal records that GTD followed the note once

  Scenario: A new People note at a renamed note's old path is a new Person
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    And "Alex Example" has the role "Painter" on the Project "Paint the fence"
    When someone renames the People note "Alex Example" to "Alex Sample" in Obsidian without updating links
    And the projection runs
    And someone adds the People note "Alex Example" with the contact_id "contact-4" in Obsidian
    And the projection runs
    Then "Alex Example" is a Person standing for the contact "contact-4", and their note declares their ID and nothing else changed
    And the Project "Paint the fence" lists "Alex Sample" as "Painter"

  Scenario: A People note renamed onto another person's note takes its place
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    When someone deletes the People note "Sam Example" and renames "Alex Example" to "Sam Example" in Obsidian
    And the projection runs
    Then "Sam Example" is found by the path "People/Sam Example.md" and still by "People/Alex Example.md"
    And GTD shows that it does not follow the People note of the other person because note_missing

  Scenario: A People note that already declares another id keeps it and waits
    Given the People notes "Alex Example" and "Sam Example"
    And the People note "Alex Example" declares the id "contact-7"
    When GTD has imported People and roles
    Then the People note "Alex Example" still declares the id "contact-7"
    And the People note "Sam Example" declares its Person ID
    And GTD shows that it does not follow the People note "Alex Example" because different_id

  Scenario: Two People notes declaring one Person ID are both left alone
    Given the People notes "Alex Example" and "Sam Example"
    And GTD has imported People and roles
    When someone copies the People note "Alex Example" to "Alex Copy" and renames the original to "Alex Moved" in Obsidian
    And the projection runs
    Then "Alex Example" is still found only by the path "People/Alex Example.md", and neither note is a Person of its own
    And GTD shows that it does not follow the People note "Alex Example" because duplicate_note

  Scenario: A Project's conversations follow its note when it is renamed
    Given its note has the conversations "active: Quote, Invoice" and GTD has imported them
    When I rename "Paint the fence" to "Paint the back fence"
    And I archive "Quote" in "Paint the back fence"
    Then the note for "Paint the back fence" has the conversations "active: Invoice; archived: Quote"

  Scenario: Conversations held in a note do not stop the note moving
    Given its note has the conversations "active: Quote, Invoice" and GTD has imported them
    And someone changes the conversations in the note for "Paint the fence" to "active: Quote; archived: Invoice" in Obsidian
    When I archive "Quote" in "Paint the fence"
    And I mark "Paint the fence" Done
    Then its note and companion folder are in the Done folder
    And GTD shows that Obsidian is not yet updated for the conversations of "Paint the fence" because conversations_edited

  Scenario: An Area that is only a folder gets its note, and nothing in the folder changes
    Given GTD has imported the Areas and the folder-only Area "Garden" with the nested note "Areas/Garden/Beds.md"
    When the projection runs
    Then the note "Areas/Garden.md" declares the Area "Garden" and nothing else
    And GTD has the Area "Garden" at "Areas/Garden.md" and nothing waits
    And nothing but that note changed in the vault
    And "Areas/Garden/Beds.md" still refers to the Area "Beds"
    When the projection runs again
    Then nothing in the vault changes

  Scenario: A Project filed in an Area that is only a folder links to its note once it has one
    Given GTD has imported the Areas and the folder-only Area "Garden" with the nested note "Areas/Garden/Beds.md"
    And the note for "Paint the fence" links to the folder "Areas/Garden/"
    When the projection runs
    Then the note for "Paint the fence" still links to the folder "Areas/Garden/"
    When I create the Project "Fix the gate" in the Area "Garden"
    Then the Active folder has a note "Fix the gate" linked to "Garden"

  Scenario Outline: A note GTD would give an Area that is only a folder is never made over something else
    Given GTD has imported the Areas and the folder-only Area "Garden" with the nested note "Areas/Garden/Beds.md"
    And <taken>
    When the projection runs
    Then the vault is as it was
    And GTD shows that Obsidian is not yet updated for the Area "Garden" because <reason>

    Examples:
      | taken                                                        | reason               |
      | someone adds a note "Areas/Garden.md" without an id          | destination_occupied |
      | someone adds a note "Areas/Garden.md" with another Area's id | destination_occupied |
      | the Area "Work" was once at "Areas/Garden.md"                | destination_occupied |
      | the Area "Work" was once at "Areas/Garden.md", where someone adds a note with the Area's id | destination_occupied |
      | someone adds a note "Areas/Beds.md" with the Area's id       | duplicate_id         |
      | Obsidian has an unresolved sync conflict on "Areas/Garden.md" | conflict             |

  Scenario: A note with the Area's id at the name GTD would give it, in any letter case, becomes its note
    Given GTD has imported the Areas and the folder-only Area "Garden" with the nested note "Areas/Garden/Beds.md"
    And someone adds a note "Areas/garden.md" with the Area's id
    When the projection runs
    Then the vault is as it was
    And GTD has the Area "Garden" at "Areas/garden.md" and nothing waits
    When GTD projects the Area "Garden" again
    Then the vault is as it was
    And GTD has the Area "Garden" at "Areas/garden.md" and nothing waits

  Scenario: An Area that is only a folder gets its note once Obsidian is back
    Given GTD has imported the Areas and the folder-only Area "Garden" with the nested note "Areas/Garden/Beds.md"
    And Obsidian is not connected
    When the projection runs
    Then the vault is as it was
    When Obsidian is connected again
    Then the note "Areas/Garden.md" declares the Area "Garden" and nothing else
    And GTD has the Area "Garden" at "Areas/Garden.md" and nothing waits

  Scenario: A note whose creation Obsidian could not confirm is found by its id and not made twice
    Given GTD has imported the Areas and the folder-only Area "Garden" with the nested note "Areas/Garden/Beds.md"
    And Obsidian saves the next note but cannot confirm it
    When the projection runs
    And the projection runs
    Then the note "Areas/Garden.md" declares the Area "Garden" and nothing else
    And GTD has the Area "Garden" at "Areas/Garden.md" and nothing waits
    And one note was created

  Scenario: A note GTD made for an Area and the owner then deleted is not made again
    Given GTD has imported the Areas and the folder-only Area "Garden" with the nested note "Areas/Garden/Beds.md"
    And the projection has brought the vault up to date
    And someone deletes the note for the Area "Garden" in Obsidian
    When GTD projects the Area "Garden" again
    Then no note is created for it
    And GTD shows that Obsidian is not yet updated for the Area "Garden" because its note is missing

  Scenario: An Area that is only a folder whose folder has gone gets no note
    Given GTD has imported the Areas and the folder-only Area "Garden" with the nested note "Areas/Garden/Beds.md"
    And someone deletes the folder "Areas/Garden" in Obsidian
    When the projection runs
    Then no note is created for it
    And GTD shows that Obsidian is not yet updated for the Area "Garden" because folder_missing

  Scenario: A child Area recorded by filing is projected once and gets its folder beside its note
    Given GTD has imported the Areas and "Home" has a companion folder
    And the nested note "Areas/Home/Garden.md"
    When I file "Paint the fence" in the nested note "Areas/Home/Garden.md" without letting the projection run
    Then the Area "Garden" waits to be projected
    When the projection runs
    Then nothing was written to the vault for the Area "Garden" but its folder "Areas/Home/Garden", and nothing waits

  Scenario: An Area that is only a note gets its folder beside the note, once
    Given GTD has imported the Areas, whose notes have no folders
    When the projection runs
    Then the vault has gained only the empty folders "Areas/Home" and "Areas/Work"
    And GTD has every Area's folder and nothing waits
    When the projection runs again
    Then nothing in the vault changes

  Scenario: A folder the owner deletes is not made again, even when the Area is renamed
    Given GTD has imported the Areas, whose notes have no folders
    And the projection has brought the vault up to date
    And someone deletes the folder "Areas/Home" in Obsidian
    When I rename the Area "Home" to "House"
    Then the Area "House" has its note at "Areas/House.md" and no folder
    And GTD has every Area's folder and nothing waits

  Scenario: A folder already there in another letter case is the Area's own
    Given GTD has imported the Areas, whose notes have no folders
    And someone adds the folder "Areas/home" in Obsidian
    When the projection runs
    Then the vault has gained only the empty folders "Areas/Work"
    And GTD has every Area's folder and nothing waits

  Scenario Outline: A folder GTD would give an Area is never made over something else
    Given GTD has imported the Areas, whose notes have no folders
    And <taken>
    When the projection runs
    Then the vault has gained only the empty folders "Areas/Work"
    And GTD shows that the folder of the Area "Home" waits because folder_occupied, and the Area itself holds nothing

    Examples:
      | taken                                          |
      | someone adds a file "Areas/Home" in Obsidian   |
      | the Area "Work" was once at "Areas/Home/"      |

  Scenario: Where Obsidian cannot make folders, the folder waits in words and the Area's note still follows it
    Given GTD has imported the Areas, whose notes have no folders
    And Obsidian cannot make folders
    When the projection runs
    Then the vault is as it was
    And GTD shows that the folder of the Area "Home" waits because folder_unsupported, and the Area itself holds nothing
    When I rename the Area "Home" to "House"
    Then the Area "House" has its note at "Areas/House.md" and no folder
    When Obsidian can make folders again
    And the projection runs
    Then the vault has gained only the empty folders "Areas/House" and "Areas/Work"
    And GTD has every Area's folder and nothing waits
