A new design, [Writing a reader can follow](https://github.com/yiouli/pixie-swe/blob/gh-594/central-writing-design/docs/writing-style/review.md), for how everything ob's agents write to a person is worded, and for checking that the person can follow it. It has three parts: one page of writing rules, a script that flags what a script can see, and an outside reader, which is a model that gets only the message and points at the sentences a person could not follow. What each message contains stays with the skill for that message.

Part of [#594](https://github.com/yiouli/pixie-swe/issues/594) and of [#523](https://github.com/yiouli/pixie-swe/issues/523). The design is not approved yet. It plans eleven increments, and this pull request builds none of them.

## What changes

- The repository had no design for how ob words what it writes for people, and the wording rules were spread over five kinds of places:
  - the writing skill;
  - two copies of its rules inside other skills;
  - the design skill;
  - the output style;
  - four scripts.
- The repository now has `docs/writing-style/`, which holds the source `design.yaml` and the three docs rendered from it. The review doc runs to 651 words outside its tables and diagrams.
- ob's design guard is the hook that warns when a design doc is edited outside the design skill. It watched nine design docs, and it now watches this one too (`design.docs` in `.ouroboros/profile.yaml`).

## How to read it

Read `review.md` first. Three parts of it carry most of the design: the overview table, the example of one real sentence before and after, and the table of writing rules. `implementation.md` is for the builder. It holds the commands, the outside reader's instructions and the build plan.

- **A trial came before the design.** A model read five real messages three times each, with nothing but the message. It flagged both passages the owner had said they could not follow, in every read.
- **The trial's numbers.** A sentence counts when it has a word the owner would not know, a pointer to something they cannot see, or a phrase standing in for a whole statement. In the two messages the owner could not follow, 27% to 46% of the sentences counted. In three messages the owner had accepted, 0% to 16% did.
- **One rewrite, from those findings.** The description of pull request #577 went from 46% to about 14%, and from 715 to 1,373 words. The owner has not read that rewrite. The trial told the model what the owner knows, and that list was my guess. The full record, with what did not work, is [on the ticket](https://github.com/yiouli/pixie-swe/issues/594#issuecomment-7049806262).
- **The design's review doc was read the same way.** Its first read came to 10% by the same count, and its later reads to between 1% and 6%.
- **Two weak spots showed, and the design carries a test for each.** This description did not settle: reads of one and the same text ran from none of its sentences flagged to two thirds of them. A message that describes the outside reader's own job seems to throw it. The verdicts also moved when the same instructions were laid out differently.
- **The design was checked against the repository three times.** Each time, a new reviewing agent on the opus model read the design and the code it names. The three found 9 blocking problems and 19 minor ones, and all of them are fixed in the design. The last blocking one was fixed after the third round, which is the final one, so no check has read that fix. It is about the test for the outside reader itself. Such a test has to fail when the outside reader is swapped for one that lets everything through, and the design had not said how.
- **Two calls the owner answered.** The outside reader runs as a separate model call with no tools, started by an ob command, and not as a subagent of the session that wrote the message. When an agent is about to send a message that the outside reader has not read, ob refuses it once, and the same command sent again goes through. This covers GitHub, Slack and questions to the owner.

I made nine choices without asking. They concern what the owner sees, and the confirmation of the request had already gone out. The appendix gives the alternative to each.

1. A chat reply is on screen before any check can run, so ob never rewrites one in place. It checks the reply afterwards, and tells the agent what it found before the agent's next reply.
2. The short notes an agent writes between two steps of its work follow the same writing rules. The output style allowed shorthand there, and that allowance goes. No check runs on the notes.
3. A chat reply gets the outside reader only when it is over 150 words and reports work the owner did not watch. A message of under 80 words gets the script alone.
4. The outside reader is shown what the owner has already read. For a confirmation of a request, that is the request.
5. A message passes when at most 20% of its sentences count, in the sense above. After three reads it goes out anyway, and the agent tells the owner which sentences still count.
6. When a rewrite makes a message longer than its skill allows, the writer leaves out a whole point. It never shortens the wording of the rest.
7. The design keeps a description of each reader: who they are, what they know, and sentences that stopped them. It is stored on that person's machine. When the owner says they cannot follow a sentence, the agent adds the sentence to that description. The addition applies in every checkout on the machine at once, and it is never committed. It does not reach a second machine.
8. Text that is fixed in ob's code, such as command output and hook messages, is out of scope.
9. The fifth increment takes the design review posted on pull request #578, which the owner found hard to understand, and rewrites it by the design's steps: draft, read by the outside reader, rewrite. The owner then reads a result before the other skills change.

