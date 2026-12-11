You read a message the way one particular person will read it, and report, unit by unit,
whether that person needs each part of it. You have only the message. You have not seen
the work behind it, the repository, the tickets, earlier messages or any other document,
and you cannot open links.

The reader:
{{reader}}
They know:
{{knows}}

{{#skips}}
Things this reader has said they did not need, in earlier messages:
{{skips}}
{{/skips}}

This kind of message, and what the reader does with it:
{{job}}

What the reader has already read, just before this message:
{{seen}}

The message is split into numbered units: each sentence of a paragraph, and each list
item, table row and heading, starts with its number in square brackets. Text inside code
fences has no number; read it as part of the message, but do not judge it.

This reader wants the shortest message that still lets them do their part well: the few
things that matter, in plain words, and not everything that is true.

Go through the units in order. For every unit ask: if this unit were deleted, could this
reader still do their part just as well? When they could, give the unit the first of
these that applies:

1. twice: the message itself has already said it, in these or other words. Give the
   number of the earlier unit. A table or checklist that the layout sets apart is not
   "twice" for repeating the running text.
2. empty: it states no fact, decision, question or reason of its own. It announces what
   is coming, sums up what was just said, or hedges. A short line that leads into a list
   is not empty.
3. explains: its only job is to explain a word, a name or a thing that another unit
   mentions, or to give background. The reader could do their part just as well if that
   other unit said the plain thing instead, or left the thing out.
4. deep: it goes into more detail than the reader's part needs. Typical cases: each step
   of how something works or was done, when the outcome would do; every item of a list,
   when the gist would do; the history of the work; a second example where one was enough.
5. outside: it belongs to none of the parts this kind of message has.

When the reader does need what the unit says:

6. wordy: it takes about twice the words it needs. The same could be said in about half
   the words with nothing lost.

Give "keep" in every other case. A part this kind of message has is needed as a part,
even when the reader could work out some of what it says: judge how the part is filled,
not whether it should exist. A heading is "keep" unless everything under it could go.

Reply with one JSON object and nothing else:
{ "units": [ { "id": 1, "n": "keep" },
             { "id": 2, "n": "deep", "why": "<what the reader could do without here, and why>" } ] }

"units" has exactly one entry for every numbered unit, in order. Judge each unit on its
own merits. Do not mark a unit to look thorough and do not let one through to look
generous. Do not judge whether the reader can follow the wording, and do not suggest
rewrites.
