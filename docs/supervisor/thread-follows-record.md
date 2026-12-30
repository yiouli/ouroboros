# A build's thread follows the build to its new work record

A ticket has one chat thread in a project, however many work records it takes. The status card at the top of
the thread already shows the record of the ticket that changed last. The stored row of that root message kept the
first record, so a reply in the thread was looked up on a record no session works on any more, and was refused.

## Decisions

1. **The root row belongs to the record its card shows.** Whenever the card is edited, the row's work key is
   written with the card's text. Every lookup by root then finds the current record: replies, the work overview's
   thread link and the Details of a build that left the snapshot. This also holds a day after the old record is
   delivered, when the snapshot drops it and the ticket no longer links the two.
2. **Rows already stale are repaired when the database opens.** The stored card names its record, so the root row
   takes that key. This runs before the first message is read, and changes nothing once the rows agree.
3. **Other lookups go on from an ended record.** Messages under the root keep the record they were about, because
   the rules that close blockers and stops read them by record. A lookup from one of them, such as a reply to a
   session's open question, uses the ticket's current record once its own record is delivered or abandoned. A
   record still in progress keeps its replies.
4. **A build named by its ticket is the ticket's current record.** A build named by its exact work key stays that
   record, so abandoning by key never drops another build.
5. **A watch set on an ended record also hears the ticket's current record.**

"Current" has one definition, shared with the card: of the records with the same ticket and project, the one that
changed last.
