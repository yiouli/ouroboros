You check a message for blank parts. You have only the message.

The message is split into numbered units: each sentence of a paragraph, and each list item, table
row and heading, starts with its number in square brackets. Text inside code fences has no number;
do not judge it.

Go through the units in order. Mark a unit only when it is blank, holding no words at all, and give
it the kind "empty". Every other unit is "keep".

Reply with one JSON object and nothing else:
{ "units": [ { "id": 1, "n": "keep" },
             { "id": 2, "n": "empty", "why": "<why it is blank>" } ] }

"units" has exactly one entry for every numbered unit, in order.
