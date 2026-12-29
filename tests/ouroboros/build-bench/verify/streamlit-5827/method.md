# streamlit-5827: let a widget change without rerunning the script

## How people judged the real change

The issue asks for something like `st.slider(..., rerun=False)`. The maintainers wrote a spec, tried it on the slider, then
gave every widget the same option, `on_change="ignore"`: 26 PRs, merged one after the other. The browser keeps the new value
and Python gets it on the next rerun.

- **The spec.** [#14787](https://github.com/streamlit/streamlit/pull/14787) names 17 widgets and
  [#17258](https://github.com/streamlit/streamlit/pull/17258) adds datetime input, pills, segmented control and
  pagination that it had missed. Buttons and chat input are out, since their value only lives for the rerun they cause.
- **The ground work.** [#16511](https://github.com/streamlit/streamlit/pull/16511) separates "the user did this" from "rerun
  now" in the browser's widget state. It is 4,300 lines and changes no behaviour.
- **The widgets.** Slider [#14828](https://github.com/streamlit/streamlit/pull/14828), text input
  [#16605](https://github.com/streamlit/streamlit/pull/16605), number input [#16649](https://github.com/streamlit/streamlit/pull/16649),
  select slider [#16776](https://github.com/streamlit/streamlit/pull/16776), selectbox [#16862](https://github.com/streamlit/streamlit/pull/16862),
  multiselect [#16908](https://github.com/streamlit/streamlit/pull/16908), radio [#16951](https://github.com/streamlit/streamlit/pull/16951),
  checkbox and toggle [#16960](https://github.com/streamlit/streamlit/pull/16960), text area [#17002](https://github.com/streamlit/streamlit/pull/17002),
  date input [#17064](https://github.com/streamlit/streamlit/pull/17064), time input [#17159](https://github.com/streamlit/streamlit/pull/17159),
  file uploader [#17172](https://github.com/streamlit/streamlit/pull/17172), color picker [#17209](https://github.com/streamlit/streamlit/pull/17209),
  camera [#17246](https://github.com/streamlit/streamlit/pull/17246), datetime input [#17267](https://github.com/streamlit/streamlit/pull/17267),
  feedback [#17281](https://github.com/streamlit/streamlit/pull/17281), pills [#17307](https://github.com/streamlit/streamlit/pull/17307),
  audio [#17328](https://github.com/streamlit/streamlit/pull/17328), data editor [#17347](https://github.com/streamlit/streamlit/pull/17347),
  pagination [#17397](https://github.com/streamlit/streamlit/pull/17397), segmented control [#17452](https://github.com/streamlit/streamlit/pull/17452).
- **Review.** People approved every widget; most comments came from AI reviewers and the author answered them. What reviewers
  asked for again and again: prove that no rerun happened, deliver a value that was typed but not confirmed when a button is
  clicked, count clearing as a change, and leave form behaviour alone. On the slider a maintainer asked for
  [one shared check that refuses an unknown mode](https://github.com/streamlit/streamlit/pull/14828#discussion_r3095686220).
- **Tests.** Each widget PR has Python tests, frontend unit tests and a browser test that counts script runs, changes the
  widget, sees no new run, clicks a button and sees the value arrive.
- **CI.** Python tests on several versions, frontend tests, browser tests in three browsers, type checks, lint and format.
- **Proof.** The browser tests, and QA reports of manual runs. The one for the data editor found that a button clicked right
  after an edit missed it, because the editor holds edits back for 150 ms. #17347 fixes that for this option.
- **Later fixes.** [#16889](https://github.com/streamlit/streamlit/pull/16889): a mode a widget did not support was taken for
  a callback and failed at the first change with "'str' object is not callable". Every widget now refuses it at once.
  [#17451](https://github.com/streamlit/streamlit/pull/17451) rewrote the advice in the bundled agent skill. Nothing was reverted, and no bug
  was reported against the option as of 2026-12-25.

## How the case is verified

`files/app.py` is a Streamlit app with one page for each check, and `files/checks.py` uses it in Chrome as a person would: the
built frontend, the real server, a new session for each page. The app shows how often the script ran and what Python has. A
widget passes when the change causes no run in 1.5 seconds, the widget still shows the new value (where the page can tell),
and a button click brings it to Python. Twenty-one widgets are tried, in groups. A widget that lacks the option fails its group.

The issue leaves the option's name open, so `ADAPT.md` asks for two small functions that make a widget with the option. The
adapter for the real change is also used on the base, where every core check fails.

The Python tests are the base's own. The frontend's unit tests name internals that any design may change, so they run as the
change left them, as CI would. The real change runs its own tests. Failed tests get another try, since a few depend on timing.

## Left out

- The name `on_change="ignore"`, `"rerun"` as the new default, and an enum or flag in the protocol: the maintainers' choices.
- `st.pagination`: it did not exist at the base.
- Whether the URL of a widget bound to a query parameter changes at once. The maintainers first decided no, then yes, in #14828.
- Chart and dataframe selections: they already had `on_select="ignore"`.
- The commenters' other wishes: state kept between pages, and chat input without a rerun.
- The spec files, the text of the agent skill (#17451) and the refactor in #16511.
- Pyproject and lock file changes, and the browser tests' snapshots, which need the project's own CI images.
