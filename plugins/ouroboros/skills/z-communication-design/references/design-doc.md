# The design doc

`docs/<area>/<part>.md` says what the part is, as it runs. A reader who never saw an earlier version
gets a true picture from it alone. Rewrite it in place at every change: never append a section about
the change, and never keep two docs of one part.

## What it shows

In this order, each as a picture first:

1. What the part is for and who uses it, in two sentences.
2. Its pieces and where each runs (a flowchart).
3. How each main use flows through them (a sequence diagram, or the flowchart's numbered steps).
4. What it stores or hands over, as a real sample.
5. What can fail and what happens then (a table: what fails, what the user sees, what recovers it).
6. Why it is built this way: one line per real choice, with the alternative set aside and why.

Leave out what no reader of the part needs, such as file-by-file plans or the build's steps.

## Words that go stale

The doc is true on any date, so it holds no change wording ("adds", "now", "no longer", "new:",
"replaces"), no dates, versions or status lines, and no "currently" or "for now". Those belong in the
change doc.
