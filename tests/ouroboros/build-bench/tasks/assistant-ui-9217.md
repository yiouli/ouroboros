# [diagrammatic] edge cases the #9213 review found in the imported chart code

The review of #9213, which moved `diagrammatic` into this repository as is, left 75 findings on the chart code itself. The same chart code ships as `diagrammatic` 0.0.4 on npm, so none of them came from the move, and each fix lands as its own pull request. Items marked **confirmed** reproduced in a render probe against the built package; the rest are review claims to verify before fixing.

### Crashes and hangs

- [ ] **Confirmed:** `niceTicks(1e16, 1e16 + 2)` never returns, because a 0.5 step is below float resolution at that magnitude and the loop stops advancing. `src/core/scale.ts` ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291396), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307609))
- [ ] **Confirmed:** `spec` looks up `REGISTRY` and `UNIT_FORMAT` through the prototype. `validateSpec({ type: "constructor" })` throws an internal `TypeError`, `Chart` with `type: "__proto__"` throws instead of rendering the inert placeholder the README promises, and a line spec with `unit: "__proto__"` throws `format is not a function`. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291433), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307682), [3](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291435))
- [ ] **Confirmed:** `DifferenceArea` throws when `reference` is shorter than `actual`. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307624), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291413))
- [ ] **Confirmed:** `ParallelCoordinates` throws on a record longer than `axes`, and counts a shorter record's missing values as zero. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307888))
- [ ] `upperBound` spreads every value into one `Math.max` call, which throws `RangeError` on very large inputs. `src/core/scale.ts` ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307777))

### Invalid geometry

- [ ] **Confirmed:** a full-turn sector draws nothing: a single-item `Pie` emits an arc from a point to itself. The same `ring` path backs a one-item `PolarArea` and a single-child `Sunburst` branch. `src/core/geometry.ts` ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307642), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291378), [3](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307789), [4](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307775), [5](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307631))
- [ ] **Confirmed:** `Treemap` writes `NaN` for a zero-valued child (`squarify`). ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307833), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291389))
- [ ] **Confirmed:** `Bump` writes `NaN` when a later series is longer than the first. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307871))
- [ ] **Confirmed:** `Scatter` writes `NaN` radii for a negative `size`. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307768))
- [ ] `Chord` ribbons traverse the target span in the wrong direction and twist. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307659))
- [ ] `Venn` sizes its circles without the pair's horizontal footprint and clips at the edges, and long labels overlap the shared label. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307619), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307702))
- [ ] `Gauge` and `ProgressRing` compute a negative radius at `width={100}`. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307811), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307779))
- [ ] `Contour` collapses for a cloud with no spread on one axis, and its ellipse angle uses `90 - angle`. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307838), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307835))

### Signed and degenerate domains

- [ ] **Confirmed:** `Column` emits a negative `height` for a negative value. `GroupedBar`, `Area`, `DotPlot`, and `Waterfall` assume the same zero floor. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307885), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307883), [3](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307648), [4](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307654), [5](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307843))
- [ ] Constant data collapses to a plot edge in `BoxPlot`, `Quadrant`, and `Scatter`, and a single log value gives `Column` a zero-height domain. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307741), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307755), [3](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307765), [4](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307783))
- [ ] Guides on the other axis widen the value domain in `StackedArea`, `Candlestick`, and `Dumbbell`. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307688), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307763), [3](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307800))
- [ ] `StackedBar` with `normalize` keeps the raw-total axis, so ticks and guides stop matching the bars. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291424), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307735))
- [ ] `Heatmap` calendar values below zero all collapse to the minimum opacity. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307639))
- [ ] `formatCompact` keeps a decimal on negative values that it rounds on positive ones. `src/core/types.ts` ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307858))
- [ ] `WorldMap` needs a positive denominator when `max` is 0. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291439))

### Zero and empty values

- [ ] **Confirmed:** `WinLoss` draws a zero outcome as a win. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307792))
- [ ] `SplitBar` draws zero-valued items as visible slivers, `Waffle` rounding can make the first share negative, and `StripPlot` draws a mean marker for an empty row. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307716), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307863), [3](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307852))

### Interaction seams

- [ ] Paths painted over the hit pads carry a missing or wrong `data-i`: `Horizon` stamps its band number as the sample index, and `Streamgraph` and the `Histogram` smooth and compare paths carry none. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307618), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307796), [3](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307825))
- [ ] `Interactive.Root` applies `highlight` only when its key changes, so marks a re-render adds stay unstamped. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291398), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307788))
- [ ] `Zoom` lets consumer pointer handlers replace its drag handlers, and maps the view through the wrapper's box rather than the svg's. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291407), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307805))
- [ ] `getSeriesColor` returns a node group's fill rather than its visible child's. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307761))

### Layout and overflow

- [ ] Marks or text clip or overlap at density: `Beeswarm` tie groups, the `Pictogram` cell floor, `StripPlot` duplicates, `DivergingBar` negative value labels, and `Slope` long labels. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307819), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307816), [3](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307693), [4](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307722), [5](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307748))
- [ ] `Histogram` places the smooth curve at bin edges instead of bin centers. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307830))
- [ ] `StackedArea` passes every point to the axis labels instead of spreading them with `labelXs`. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291422))
- [ ] `Heatmap` row label keys collide on blank labels. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291420))
- [ ] `Icicle` recomputes each slice's branch, which is quadratic on large trees. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307760))
- [ ] `DotMap` renders one circle per unit with no upper bound. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291417))
- [ ] `Choropleth` and the other tile hosts lay custom `Tile[]` out in a fixed 200 by 120 area. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291411))

### API and data

- [ ] `Chart` consumes `unit` as the shared format, so a pictogram spec's numeric `unit` never reaches `Pictogram`. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307627), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291431))
- [ ] `Quadrant` accepts a point `label` and never draws it. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307758))
- [ ] `Network` can accent a node other than the one the layout centers. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307846))
- [ ] `DifferenceArea` ignores `legend={false}`, and its fills do not split where the series cross. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307868), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307621))
- [ ] `PolarArea` maps value to radius rather than to area. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307876))
- [ ] Somaliland and Kosovo share `XK` in the world data. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236307707), [2](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291442))
- [ ] `shadcn.css` does not state which shadcn theme format it expects. ([1](https://github.com/assistant-ui/assistant-ui/pull/9213#discussion_r4236291426))

<!-- rupic:badge:start -->
<a href="https://rupic.dev/s/s2.2X53EGVWug-1dfwfeX87cbP5oTwERrE6ALcp7zwJPkwXyWEf5wNFLsyURqs?ref=github" target="_blank" rel="noopener noreferrer"><picture><source media="(prefers-color-scheme: dark)" srcset="https://rupic.dev/badges/track-dark-v1.svg"><img alt="Track in Rupic" src="https://rupic.dev/badges/track-light-v1.svg"></picture></a>
<!-- rupic:badge:end -->
