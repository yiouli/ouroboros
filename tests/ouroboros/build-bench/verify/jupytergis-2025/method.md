# jupytergis-2025: the temporal controller's slider doesn't change the map

A JupyterGIS map can show a temporal controller for a vector layer whose features have dates. Its slider picks a time frame, and the
map should show the features inside it. Both renderers, OpenLayers and MapLibre, ignored it and kept showing everything.

## How people judged the real change

The change is one PR, [#2030](https://github.com/geojupyter/jupytergis/pull/2030).

- **Review.** A maintainer refused [the first version](https://github.com/geojupyter/jupytergis/pull/2030#issuecomment-7304246856):
  it was a special case instead of a general fix, and it skipped the time window without a word when a layer's own conditions were
  joined with "any". The author [rebuilt it](https://github.com/geojupyter/jupytergis/pull/2030#issuecomment-7316118993) so that every
  vector renderer applies the layer's filters. Later comments asked for a stricter type than `any[]`, to drop a dependency that only a
  test used, and to put a small new file back into its one caller.
- **Tests.** Unit tests of the filter expression and of the compiled layers: conditions joined with "any", two symbology layers,
  a heatmap, a layer without symbology.
- **CI.** Unit tests, lint and format checks, builds, and browser tests of JupyterLab.
- **Proof.** Screenshots before and after in both renderers, with one and with two symbology layers and one point without a date.
  The author later [tried it by hand](https://github.com/geojupyter/jupytergis/pull/2030#issuecomment-7657892871) in OpenLayers.
- **Later fixes.** None to this behaviour as of 2026-12-29. [#2077](https://github.com/geojupyter/jupytergis/issues/2077), still open,
  asks to stop rebuilding the layer at every move, which is about speed.

## How the case is verified

`run.sh` builds the extension and starts JupyterLab with it. `files/checks.mjs` opens small documents from `files/scenes.mjs` in
Chromium, in both renderers. Each holds one layer of features dated through 2024, on an empty map. The check selects the layer, opens
the controller from the toolbar, and moves the slider with the arrow keys, forward and back. It reads the frame from the slider and
its step, takes a screenshot, and looks at the pixels where each feature lies: a feature inside the frame must show and any other must
not. So it doesn't matter how a change hides a feature. The places come from the map objects that the project publishes for its own
browser tests.

Except for the first two items, which take one renderer each, a behaviour passes only when it holds in both.

The project's unit tests, and its browser tests of vector layers, run as they were at the base; the real change runs its own
versions. Lint and format checks look at the files a change touches.

## Left out

- Vector tile layers: the controller can't be opened for them.
- Layers from Shapefile and GeoParquet sources in MapLibre: the author says the slider still doesn't work there, and it was merged so.
- Keeping the window when something else in the layer is edited, which the PR names as an older problem out of its scope.
- The controller's labels, which can be a day off in some time zones. The PR names this as an older problem too.
- What the map shows after the controller opens and before the slider moves: the issue speaks of moving it only.
- The play button, a layer with no symbology at all, and how fast the map follows the slider.
- The other browser tests of the project, which cover other parts or need QGIS.
