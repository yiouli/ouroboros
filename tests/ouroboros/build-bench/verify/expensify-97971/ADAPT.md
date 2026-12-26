# The adapter: one file, `pieces.tsx`

The tests need the shared pieces a selection list row is built from, and one row put together by hand from them, as in the
issue's "Granular" example. Write `pieces.tsx` with these two exports. It is copied into a new folder at the root of the project, so it can
import with the project's aliases (`@components/...`).

`pieces`: an object. Each entry is the component itself (the same function the rows render, not a wrapper you write):

- `Pressable`: the shared pressable root of a row, which takes the item and calls back on press.
- `TextColumn`: the column that holds the title and the subtitle.
- `Title`, `Subtitle`: the row's main text and the second line.
- `RBRIndicator`: the red or green dot.
- `RightCaret`: the arrow at the right end.
- `CompactAvatar`: the small avatar of the multi-select and user filter rows.
- `avatars`: an array of the pieces that draw a user row's avatar (for a report, a user, a workspace). One is enough if the change has one.

An entry the change has no shared piece for: leave it `undefined`, with a comment that says what you looked for.

`GranularRow`: a component with the props `{item, onSelectRow, isFocused, isFocusVisible, shouldDisableHoverStyle}`. It renders the
issue's example with the pieces: the pressable root with those props, and inside it a row with an avatar for `item.reportID`
(fallback name `item.text`), a text column with `item.text` as title and `item.alternateText` as subtitle, the dot for
`item.brickRoadIndicator`, and the right caret. Tooltips are off. Give the pieces no hover or focus props, even if they accept
some: the tests check that this state reaches them through the row's context. A part the change has no shared piece for: leave it out
of the row, with a comment, and build the rest. If the change has no shared pressable, make `GranularRow` throw an error that says so.

To run a test in this checkout: `export PATH=/work/node-$(tr -d 'v \n' < .nvmrc)/bin:$PATH`, then
`TZ=utc NODE_OPTIONS=--experimental-vm-modules npx jest <a scratch test under tests/unit>`.
