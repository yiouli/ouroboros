---
name: z-communication-design
description: Step of /ob:build, and of any session whose owner asks why something is built the way it is. Explains a design to the owner in pictures, tables and examples, not paragraphs.
user-invocable: false
---

# Explaining a design

The owner reads an explanation to make a call: approve a pull request, settle a requirement, or pick
between two options. They read it once, with nothing else open. **Show, then say.** Every structure,
order, state, data shape, screen and choice goes in a picture, a table or a real example. Words carry
only what a picture can't: a reason, a risk, what is not proven.

Two places use this skill:

- **The design-explainer agent** (`ob:design-explainer`), which `/ob:build` starts in the background
  with a brief. It writes the part's design doc and the build's change doc
  (`references/design-doc.md`, `references/change-doc.md`).
- **Any session whose owner asks** why something is built a way, what the drawback is, the pros and
  cons of two options, or how a part works. Answer in your reply, as "Answering a question" below says.

## The method

1. **Name the call.** Write down, for yourself, what the reader decides after reading. Everything that
   doesn't help that call stays out.
2. **List what they must see to make it.** Usually: how the part works, what changes, the options with
   what each costs, and what the change does to something the owner already knows. Answer before they
   ask the questions owners ask: why this way, what else was possible, what it costs, what breaks or
   changes for them, and why they are being asked at all.
3. **Pick a picture for each.** `references/pictures.md` says which picture shows which point, with a
   small example of each. Draw Mermaid as `references/diagrams.md` says, to avoid its syntax traps.
4. **Put the point in one sentence before each picture**, and the reason, when there is one, after it.
5. **Use real names and real values**: the files, commands, parts and data the code has. Mark a made-up
   value as an example.
6. **Cut words.** No paragraph runs past three sentences or 60 words. A paragraph that walks through
   parts, steps, states, fields or screens becomes a picture. Write every sentence to the Readable
   output style.
7. **Read it once as the owner**, top to bottom with nothing else open, and fix the first place you
   would stop or have to ask. Nobody else reviews it.

## Answering a question

The owner asked in a terminal or in Slack, where Mermaid doesn't draw and Slack doesn't show tables.

1. The answer in one sentence first: the reason, or which option and why.
2. Then show it in what the place draws: a small table in the terminal, a code block with a real example
   (an input and what comes out, a config, a log line) in either place.
3. Name the alternative and what it would cost, in a line each, and what it changes for anything the owner
   mentioned.
4. When the answer needs a diagram, or runs past a screen, start `ob:design-explainer` in the background
   with a brief for an answer doc, keep working, and send its link when it returns.

## Where docs go

When `ob records path` prints a folder, the project keeps its records on its `ob-records` branch: the docs
live in that folder's `docs` folder, and `ob records save <file>...` commits them and prints each one's
URL. Otherwise they go in the checkout's `docs` folder, uncommitted, and the build commits them with its
pull request.

| File | Holds |
| --- | --- |
| `docs/<area>/<part>.md` | The design doc: the part as it is, rewritten in place at every change |
| `docs/<area>/changes/<YYYY-MM-DD>-<slug>.md` | One build's change doc: before and after, the owner's decisions, effects outside the request |
| `docs/<area>/answers/<YYYY-MM-DD>-<slug>.md` | An answer too big for a reply |
