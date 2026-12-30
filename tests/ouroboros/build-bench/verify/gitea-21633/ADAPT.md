# The adapter: one file, `view.mjs`

The tests open Gitea in a browser (Playwright), on a commit, compare or pull request page that shows changed files. The task does not say
where the rendered diff of a Markdown file is reached or how it looks, so `view.mjs` tells the tests. Write it with these two exports.

`openRendered(page, path)`: async. `page` is a Playwright page, already loaded, that shows the changed files. `path` is the
file's path in the repository after the change (before it, for a deleted file). Do what a person would do there to see the rendered
diff of that file: click the button, tab or link, and follow it to another page if the change has one. Then wait until it is loaded. Return one of these:

- a Playwright `ElementHandle` of the smallest element that holds the whole rendered diff of that file, both sides when they stand side by side.
- `null`, when the page offers no rendered diff for that file while it does for others.
- `{ message: "<its text>" }`, when the change shows a message in place of the diff, such as that the file is too large.

If a file's box is folded, or its content must be loaded first, do that as a person would. If the rendered diff shows without a click,
find it and return it. When the change offers no rendered diff at all, throw an error that says so. Never open an address by hand
that no button or link leads to. Never change the page's content or styles. Give each wait up to 90 seconds.

`openSource(page, path)`: async. `page` is such a page, freshly loaded. Do what a person would do to see the line by line source diff of
that file. If it shows at once, do nothing.

The tests judge the content and the marks in the element themselves: the adapter must not check them.

To try the adapter, run from the project's root:
`. "$VERIFY/files/env.sh"; node "$VERIFY/files/check.mjs" --try "$ADAPTER"`. It starts the built server with the test files, opens a commit's rendered
diffs through the adapter, and prints what each call returned.
