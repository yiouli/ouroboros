# gitea-21633: show changes to a Markdown file as rendered text

Gitea shows a changed Markdown file only as lines of source. The issue asks for GitHub's "rich diff", which shows the rendered
document with its changes marked. It gives one example, a commit on GitHub, and leaves the place, the look and every detail open.

## How people judged the real change

The change is [#40509](https://github.com/go-gitea/gitea/pull/40509). It replaced [#37167](https://github.com/go-gitea/gitea/pull/37167), an
earlier attempt whose reviews set most of the bar.

- **Review of the first attempt.** One maintainer asked what happens to a changed link, tag, code block, formula and diagram
  ([comment](https://github.com/go-gitea/gitea/pull/37167#issuecomment-4223889458)), then to changed paragraphs and table cells, and objected to a
  mark that mixes the letters of two words ([comment](https://github.com/go-gitea/gitea/pull/37167#discussion_r3064439242)). Another asked for a limit on large files
  and for work only when the view is opened ([comment](https://github.com/go-gitea/gitea/pull/37167#issuecomment-4225104275)).
- **Review of the real change.** A maintainer pushed two commits: a file renamed from a name that isn't Markdown broke the view, a whole document needed a
  time limit, and invisible characters had to be escaped. He also asked for marks on a list's start number and a cell's alignment, for unique
  ids, and for an exact test. Another aligned the marks with GitHub's on 75 edits. A third asked to move logic from the template to Go.
- **Tests.** Unit tests of the comparison, a test of renamed files, and an integration test that opens the view from a comparison.
- **CI.** Linters, format and dependency checks, frontend tests, unit tests, integration tests on four databases, and browser tests.
- **Proof.** Screenshots of words, formatting, lists, tables, code, formulas and diagrams.
- **Later changes.** [#40603](https://github.com/go-gitea/gitea/pull/40603) folds unchanged passages, which a user asked for afterwards.
  [#41242](https://github.com/go-gitea/gitea/pull/41242) limits the memory of a comparison. No revert or other fix followed as of 2026-12-29.

## How the case is verified

`files/check.mjs` starts the built server with a repository of changed Markdown files, and opens commit, comparison and pull request pages in
Chromium. The adapter says how a person reaches the rendered view of a file there and which element holds it. It judges nothing.

- **What is marked** (`files/look.mjs`). A check collects what a reader can see on a text and on what holds it: background, border, line through or
  under it, colour, or a sign beside it. A text is marked when it has something that the unchanged texts lack. So a bar beside a block, coloured
  words, and two versions side by side all pass. Added and removed text must look different from each other.
- **Asked** is only this: from a commit or a pull request a person reaches a rendered view, and added and removed paragraphs show and are marked. A change that
  serves only one of the two pages still passes `rendered-view`. The two checks of marks use the commit page, because the issue's example is one.
- **Dangerous Markdown.** Script tags, event attributes and script links stand in changed and unchanged paragraphs, some written as harmless
  text. Nothing may run or reach the page as live markup, and the harmless text must stay text.
- **Slow comparison.** One file of 50,000 words is rewritten whole. A diff or a message counts. The limits are far above what the real change needs.
- **Tables and code.** A changed cell must stand out from the other cells, which a maintainer asked for by name. In a code block a marked line and a whole old and new block both pass.
- **Formulas.** The new formula must be drawn in full. Old and new may both show.
- **The project's own tests** run as they are in the change, since a change may alter an internal signature and its callers in the tests. They run as another user, because
  they refuse to run as root. The integration tests run on SQLite, and only those for comparing, commits, pull requests and repository pages.

## Left out

- Which other formats get the view, whether the source stays the first view, and the web editor and the wiki. The issue names only Markdown files and leaves the rest open.
- Marks for a change that alters only formatting, a link's address, a list's start number or a cell's alignment. Designs differ, and the issue says nothing.
- Diagrams, which take a frame and seconds to draw. The formula check covers the same risk.
- Invisible characters, duplicate ids, and a link to a comment on a line that the rendered view hides. A careful engineer could miss them, and only one reviewer raised each.
- Memory. The real change needed 4 GB for a 128 KB file made for that purpose, until #41242 a month later.
- Readers who may see a pull request but not the code. The real change hides the view from them, but no reviewer asked for it.
- The other three databases, the Swagger checks and the project's browser tests, which this change doesn't touch.
