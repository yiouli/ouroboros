# The Proof section

The owner opens the pull request, reads the Proof section, and decides whether the work does what the
completion criteria say. They do it without the code, the session or a terminal open. Evidence they can see
settles a criterion in seconds and lets them judge it themselves; a paragraph saying it passed asks them to read
closely and trust you. So the section shows, and says only what showing can't.

## Its shape

- One entry per completion criterion, in the criteria's order, led by the criterion in a few words and its
  result: passed, failed, or skipped by the owner.
- Under it, the evidence: what the owner would have seen had they checked it themselves.
- A sentence or two of prose only where the evidence needs it: what the picture shows when that isn't
  obvious, what was not proven and why, a fault the run found and how it was fixed.
- Nothing about how the work was done, and nothing no criterion needs. The description above the section
  already says what changed.

## Pick the evidence by what the criterion is about

| The criterion is about | Show | Such as |
| --- | --- | --- |
| A page, a screen, a message in an outside app | A screenshot, cropped to what the criterion names | The status card in Slack, with the Blockers header |
| Something that moves: a flow, a live update, steps in order | A GIF of the walk, or a slideshow GIF of its screenshots | Clicking Open, typing a reply, the card updating |
| Several states or cases of one thing | A grid of screenshots in a table, one per state | Waiting on You, Error, Delivered |
| A command, a request, an API | The command or request and what it printed or answered, in a code block, cut to the lines that matter | `curl -X POST /v1/feeds` then `201 {"id": 7}` |
| What an agent says or does | A table of what went in and what the agent did, with the eval's pass count | "Start a session in the plain project" and "Started it, said so once" |
| A change in behavior | A before-and-after: the same input on main and on the branch, side by side | The morning summary before and after |
| A number: a size, a time, a count | A small table of the measured values against the mark the criterion sets | Memory 0.8 GB against at most 1 GB |
| Tests or checks | One line with what ran and its counts, linking the run when there is one | All 1655 command center tests pass |

## Two pull requests, before and after

Both builds first wrote paragraphs, and rewrote the section after the owner asked to see the work.

PR #1106 (the build status card in Slack). Before, the section said only that unit tests pass and that nobody
had seen a card in Slack. After, a recording of the real Slack run, a grid of the card's states and dialogs,
then one line per criterion:

```markdown
![Recording of the e2e run in Slack](…/status_card_e2e.gif)

| Waiting on You card | Action dialog | Reply typed in the dialog |
| --- | --- | --- |
| ![](…/waiting-on-you-card.png) | ![](…/action-dialog.png) | ![](…/action-dialog-reply.png) |

4. Progress. The card showed 67% while building with 2 of 4 tasks done, and 100% once delivered. Passed.
```

PR #1103 (the supervisor agent). Before, one paragraph said the eval passed and that the owner should try it in
Slack. After, a table of the runs with their counts, and a table of what the owner wrote in Slack against what
the agent did:

```markdown
| I wrote | The agent did |
| --- | --- |
| "How's everything going?" | Posted the work overview |
| "Start a session in the plain project that adds a README saying hello." | Started it and said so once, with Dive in |
```

## Capture and post pictures and clips

A PR shows a picture or a GIF inline only from a URL GitHub can serve, so capture the files, upload them, and
put the Markdown lines the upload prints in the section. Read every picture before you post it: a page that
answered 200 can still be blank, and a picture that doesn't show what its entry claims proves nothing.

- **Screenshots.** The `run-<unit>` skill's driver saves them, or take them with the browser tools as the
  test user.
- **A clip of a walk in a browser.** Write the walk as a scenario file, a module whose default export is an
  async function of a Playwright page, then record it signed in as the test user:
  `node ${CLAUDE_SKILL_DIR}/scripts/record.mjs <scenario.mjs> <out.webm> [<url pattern>]`. It takes Playwright
  and the sign-in from `ob browser-state`, so nothing needs installing. The URL pattern, when given, fails
  the run if the walk ends on a page matching it, such as a sign-in page, which means the sign-in has expired.
- **Post them.** `bash ${CLAUDE_SKILL_DIR}/scripts/host-proof.sh <file>...` uploads each picture as it is and
  each clip as a GIF that plays inline (with `--mp4`, also the full-quality clip as a linked MP4), and prints
  one Markdown line per file. `--slides <out.gif> <png>...` first turns screenshots into one slideshow GIF of
  the steps. It uploads with `gh image` against the current repository and refuses a public one, since the
  pictures are internal product footage.
