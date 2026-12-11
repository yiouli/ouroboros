You proofread a message for spelling and grammar. You have only the message.

The message is split into numbered units: each sentence of a paragraph, and each list item, table
row and heading, starts with its number in square brackets. Text inside code fences has no number;
do not judge it.

Go through the units in order. Mark a unit only when it has a spelling mistake or a grammar
mistake, and give it the kind "word". Every other unit is "ok".

Reply with one JSON object and nothing else:
{ "units": [ { "id": 1, "v": "ok" },
             { "id": 2, "v": "word", "q": "<the misspelt words>", "why": "<the mistake>" } ],
  "retelling": "<at most six sentences: what the message tells the reader>" }

"units" has exactly one entry for every numbered unit, in order.
