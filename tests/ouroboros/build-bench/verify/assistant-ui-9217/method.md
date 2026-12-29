# assistant-ui-9217: 41 small fixes to an imported React chart package

## How people judged the real change

The issue lists about 40 faults that review bots found in `diagrammatic`, a package that draws SVG charts. It asks for one
pull request per fix. 41 were merged from October 12 to 15, 2026. This is what they cover (numbers are pull requests of
[assistant-ui](https://github.com/assistant-ui/assistant-ui/issues/9217)):

- Crashes and hangs: #9443, #9634, #9661, #9665, #9675, #9677.
- Invalid shapes: #9667, #9673, #9676, #9678, #9681, #9686, #9688, #9716.
- Negative, constant and zero values, and axes: #9494, #9663, #9664, #9666, #9668, #9672, #9682, #9684, #9694.
- Hover, highlight and zoom: #9669, #9674, #9685, #9689.
- Dense marks and layout: #9662, #9671, #9679, #9683, #9690, #9693, #9752.
- Data, API and docs: #9680, #9687, #9691, #9692, #9742, #9743, #9749.

- **Review.** Bots wrote nearly all comments, and the maintainer answered each one. Many blocking comments were about a fix
  that broke charts that were right before, or that missed a sibling chart. Examples: guides on the other axis also moved
  RangeBar, MirroredArea and StackedBar ([#9666](https://github.com/assistant-ui/assistant-ui/pull/9666)). Every pointer move
  scanned all marks ([#9669](https://github.com/assistant-ui/assistant-ui/pull/9669)). Labels that fitted were cut
  ([#9688](https://github.com/assistant-ui/assistant-ui/pull/9688)). The built-in hexagon map changed size
  ([#9690](https://github.com/assistant-ui/assistant-ui/pull/9690)). These became the expected items. For the outside fix
  [#9634](https://github.com/assistant-ui/assistant-ui/pull/9634), the maintainer ran its new tests on main to see them fail.
- **Tests.** Nearly every fix has a test that fails on main. Snapshots of whole charts are banned by the repository's
  [AGENTS.md](https://github.com/assistant-ui/assistant-ui/blob/main/AGENTS.md), and one was removed in review
  ([#9663](https://github.com/assistant-ui/assistant-ui/pull/9663)).
- **CI.** Unit tests, type checks and builds of the changed packages, and a changeset check
  ([example](https://github.com/assistant-ui/assistant-ui/pull/9693/checks)).
- **Proof.** Test results before and after. [#9683](https://github.com/assistant-ui/assistant-ui/pull/9683) also has render
  times (8,017 slices: 259 ms before, 36 ms after). Nobody posted a screenshot.
- **Later fixes.** None undoes what is checked here. One merged fix is wrong, though. The issue says Chord ribbons twist, as
  a claim to verify. They did not: [#9681](https://github.com/assistant-ui/assistant-ui/pull/9681) made them cross themselves.

## How the case is verified

`files/page.tsx` renders charts in Chrome through the package's public entries and measures what is drawn: boxes, outlines,
filled points and texts, never markup or internal names. Hover, drag and wheel are real mouse input. `files/drive.mjs`
bundles the change's source and gives each check a page and 30 seconds, so an endless loop fails only its own check.
The ten core items are the faults the issue marks as confirmed.

`files/pinned.ts` holds the base's layout of charts that were already right, and the change must draw them the same. The
labels of Venn may move, StackedBar's segments may shift by up to 3 px, and the circle on a 120 px map may shrink, because
sound fixes do all three.

`run.sh` also runs the package's own tests, the base's tests, the type check and the changeset check. Two base tests are
skipped. One pins constant data to the plot's edge, which the issue calls a fault. The other reads the return value of an
internal function. The base passes eight checks, all of them for things a change must not break.

Three items need a reader: the docs of the shadcn colour format, the Chord ribbons (the real change fails this one; the
`NOTE chord-ribbon` line in `run.log` says whether they cross), and whether the fixes have tests.

## Left out

- Ticks that are off by a rounding error, from #9677. The issue does not mention them.
- One pull request per fix, formatting and lint (a bot fixes those).
- The names `unit` and `maxDots` that #9752 gave DotMap. Any limit with a printed scale passes.
- Whether a share axis runs to 1 or to 100, and whether custom tiles that fit the canvas are enlarged. Both are free choices.
- Pie slices close to a full turn, curved edges in DifferenceArea within half a pixel, and log scales beyond Column.
- The run on React 18.
