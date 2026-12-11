# ob's word list

`ob prose check` reads this file from the plugin at run time. Its rule `word` flags each term of
the first table, as a whole word or phrase in any case, and prints the plain words to say instead.
The person's own terms, which `ob prose learn --word` records, are added to it.

Only a coined name or a phrase of two or more words goes on the list. An ordinary English word
never does, because the rule would then flag ordinary text; the outside reader catches those. A
term the owner says they know comes off the list.

## In-house words

| Term | Say instead |
| --- | --- |
| `spec: null` | this test is planned and has not been written yet |
| `flowId` | what the test verifies |
| `catalog row` | a planned test |
| `check round` | one pass of the design check |
| `needs no yes` | goes ahead without asking |
| `first ask` | the first time it asks |
| `Adapt rows` | the rules for a change found during the build |
| `confirmed reading` | how the agent read the request, which the owner confirmed |
| `in-place mode` | revising the design in its own file |
| `hard call` | a decision only the owner can make |
| `ready channel` | the Slack channel a new session starts in |

## Layout labels

A label that a skill's layout defines passes the rule `label` wherever the check runs. A label
joins this list in the increment that switches its skill over to the writing step.

| Label |
| --- |
| `Link` |
| `Not tested` |
| `Must fix` |
| `Should fix` |
| `Nit` |
| `Reason` |
| `http` |
| `https` |
