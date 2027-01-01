---
name: z-communication-design
description: Step of /ob:build, and of any session whose owner asks why something is built the way it is. Explains a design so the owner understands it well enough to decide.
user-invocable: false
---

# Explaining a design

The owner reads an explanation to make a call, such as approving a pull request or settling a
requirement. They built the product and read code, but they were not in the session, and they read
once with nothing else open. The explanation has done its job when they can make the call without
asking you anything.

**Use the easiest format to understand, as much as you can, in place of blocks of text.** Draw what
you would draw on a whiteboard for a fellow engineer. Show a real example with real names and
values. Lay a comparison out side by side, and a screen as a mock. Pick whatever fits what you are
explaining; nothing here is a template. Words carry what a picture can't, such as a reason or a risk.

**Write the words to the Readable output style.** Open with what changes for the owner. Give each
call as a sentence that says what was chosen, then one that says why. A table is for comparing
several things along the same lines, never for a reason broken into cells. Name things by what the
owner already calls them, not by labels you made up while working.

Tools that make picking and drawing easier:

- `references/formats.md`: what tends to work for what the reader must see, with small examples.
- `references/diagrams.md`: Mermaid's syntax traps, so a diagram draws on GitHub.
- `node ${CLAUDE_PLUGIN_ROOT}/skills/z-communication-design/scripts/preview.mjs <file.md>`: draws a
  doc the way GitHub shows it and prints a screenshot's path. Read the screenshot to see what the
  owner will see.
- `ob prose read <file.md> --reader owner`: an outside reader marks each sentence the owner could
  not follow or could do without, so you can cut or reword it.

## The docs

| File | What it is for |
| --- | --- |
| `docs/<area>/<part>.md` | The part's design doc: how the part works, whole and timeless, as merged |
| `docs/<area>/changes/<YYYY-MM-DD>-<slug>/change.md` | One build's change doc: what the build changes, and the calls it made with what each gave up |
| `docs/<area>/changes/<YYYY-MM-DD>-<slug>/<part>.md` | The part's design doc with the build's change in it, which the owner reviews with the change doc |
| `docs/<area>/answers/<YYYY-MM-DD>-<slug>.md` | An answer too big for a reply |

The change doc links the proposed design doc. When the pull request merges, the proposed design doc
becomes `docs/<area>/<part>.md`, with whatever other merges changed in that file since folded in.

When `ob records path` prints a folder, the docs live in that folder's `docs` folder, and
`ob records save <file>...` commits them and prints each one's URL. Otherwise they live in the
checkout's `docs` folder and travel with the pull request. There the build's branch is already the
proposal, so the design doc is written at `docs/<area>/<part>.md` directly, and the change folder
holds only `change.md`.
