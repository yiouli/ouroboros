# jupyterlab-19816: a `=` or `-` line inside `$$` math becomes a heading

## How people judged the real change

The change is three PRs. [#19903](https://github.com/jupyterlab/jupyterlab/pull/19903) and its follow-up
[#20004](https://github.com/jupyterlab/jupyterlab/pull/20004) fix the editor, and
[#19818](https://github.com/jupyterlab/jupyterlab/pull/19818) fixes the table of contents.

- **Review.** A reviewer requested changes on #19903: in `The energy is $$` / `E = mc^2` / `$$` / `where *m* is the mass.`
  the closing `$$` opened a new block, so the text after it was colored as LaTeX. The same reviewer noted that text after
  a closing `$$` on the same line lost its Markdown, and
  [later](https://github.com/jupyterlab/jupyterlab/pull/19903#pullrequestreview-5429465259) that a `$$` opened after text
  still gave a heading. A maintainer fixed the first note and unclosed `$$` before the merge, and #20004 fixed the second.
  On #19818 a maintainer pushed commits so that `# Case $n > 0$` keeps its `>` and a heading between two dollar amounts
  stays listed.
- **Tests.** Syntax tree tests in `mathparser.spec.ts`, heading lists in the table of contents' `markdown.spec.ts`, and one
  test that a cell passes its math options on.
- **CI.** Unit tests for each package, browser tests, type checks, Prettier and two ESLint configurations.
- **Proof.** Before and after screenshots of the editor and of the table of contents. A maintainer added parse times for
  large documents to #19903.
- **Later fixes.** None to what the issue asks, as of 2026-12-26. [#20580](https://github.com/jupyterlab/jupyterlab/pull/20580)
  changed the colors of all multi-line math, which is an older issue
  ([#14595](https://github.com/jupyterlab/jupyterlab/issues/14595)).

## How the case is verified

- `files/verify-toc.spec.ts` asks the file editor's table of contents model and a notebook's Markdown cell for their headings.
- `files/verify-editor.spec.ts` opens the text in a CodeMirror editor, with the Markdown language the application registers,
  and reads the highlighting classes on the page. A LaTeX command must be colored as a command and not as a heading. It does
  not look at the syntax tree, so a change may keep the math in a paragraph or make it a block.
- Both run in jsdom, not in a real browser.
- Behavior that worked before the change is checked too: prices, unclosed `$$`, `$$` in code, real headings, line numbers.
  In `Basic costs $5.` / `## FAQ` / `Free tier costs $0.` the renderer itself takes the middle line for math. The maintainer
  still kept the heading listed, as it was before, so a change that copies the renderer exactly fails `toc-other-dollars`.
- The project's own tests are the base's versions for highlighting, the table of contents, math removal, the Markdown viewer,
  the file editor and Markdown cells. The test `Block math $$ on multilines` is left out because it pins the syntax tree. Two
  codemirror test files that need a generated grammar and the code cell tests that need a Jupyter server are left out too.

## Left out

- The new syntax tree shape (`$$` math as a top-level block), and lines in the math that start with `- ` or `> `. The
  maintainers got the second from their design; the issue is only about heading underlines.
- An escaped `\$$` in the math. The base does not handle it, and only an automated review asked for it.
- `\\[ ... \\]` math, which #19903 says it does not fix, and Markdown fences nested in Markdown.
- Passing the typesetter's math options to the heading parser, and text such as `user@@1$x$` that looks like a placeholder.
- A `---` line right after a closed `$$` block, which the renderer reads as a heading underline.
- Parse time: the maintainer cared about it, but gave no limit that a change could be held to.
- The project's `integrity` check, which needs the Python build tools and changes files even on the base here.
