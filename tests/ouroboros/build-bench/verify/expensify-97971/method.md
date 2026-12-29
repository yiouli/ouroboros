# expensify-97971: build selection list rows from shared pieces

Expensify's lists have about fifteen kinds of rows. Each copied the same title, subtitle, avatar and caret code and took a pile of
boolean props. The issue asks for shared pieces that learn the row's hover and focus from the row itself, for the existing rows to
become thin wiring over them, and for one hook in place of the copied highlight animation. A plan in the comments splits it in six.

## How people judged the real change

- **The pull requests**, eight in seven weeks:
  - [#98771](https://github.com/Expensify/App/pull/98771): the first pieces, the search router row, and the highlight hook for the task and chat rows.
  - [#99177](https://github.com/Expensify/App/pull/99177): the row with a checkbox or radio button, the single-select, travel and card rows.
  - [#99421](https://github.com/Expensify/App/pull/99421): the small avatar and the multi-select rows. [#100306](https://github.com/Expensify/App/pull/100306): the avatars and the user rows.
  - [#100954](https://github.com/Expensify/App/pull/100954): the last rows, then the old pressable row and its flags deleted. [#101417](https://github.com/Expensify/App/pull/101417): the highlight hook for the expense rows.
  - [#102207](https://github.com/Expensify/App/pull/102207) and [#102254](https://github.com/Expensify/App/pull/102254): one more flag, then every prop nobody set or read.
- **Review**: the maintainer asked for less configuration wherever a piece still had some, such as the hook's `variant` option, which the issue itself had sketched ([#98771](https://github.com/Expensify/App/pull/98771)), and a flag that only chose a badge ([#100954](https://github.com/Expensify/App/pull/100954#discussion_r4066022573)). The other reviewer looked for looks that changed by accident: a row's padding on phones ([#99177](https://github.com/Expensify/App/pull/99177)) and a row height lost in one filter ([#102254](https://github.com/Expensify/App/pull/102254)). An automated review found an avatar that had shrunk in two lists, which the author fixed before the merge ([#100954](https://github.com/Expensify/App/pull/100954)).
- **Tests**: unit tests of the pieces, the hook and most moved rows came with each pull request.
- **CI**: Jest, the type check, ESLint, unused code (Knip), spelling, React Compiler and performance checks. A failing type check held [#99421](https://github.com/Expensify/App/pull/99421).
- **Proof**: manual steps with videos on each platform: rows look "as before", and in the approver list the avatar border and role badge light up together with the row ([#100306](https://github.com/Expensify/App/pull/100306)).
- **Later fixes**: none that shows the change was wrong. Bots tied four release blockers to it, and people traced each to another pull request ([status, 6 October](https://github.com/Expensify/App/issues/97971)). [#102628](https://github.com/Expensify/App/pull/102628) removed a width limit on subtitles that was older than the change.

## How the case is verified

Everything runs in one checkout with Jest, with no browser. An adapter names the change's shared pieces, since the issue leaves their names and files open.

- **The pieces** (`verifyRows.tsx`): a row is put together by hand from the pieces, as in the issue's example, then hovered and focused. The caret and the avatar border must follow without being told.
- **The existing rows** (`verifyRows.tsx`): each row is rendered, and the text, dot, caret or avatar it shows must be drawn by the change's own shared component. A row that only looks right with its own copy fails. The user rows may draw their name themselves, because the real change left them so.
- **What pages see** (`verifyPresets.tsx`): twenty renders of the rows are compared with `presets.json`, which was written at the base: texts and their type, buttons, dots, avatar sizes, roles, states and presses. The focus test compares a row the list focused silently with one that shows its focus.
- **The highlight** (`verifyHighlight.tsx`): the six Search rows are rendered, and the colors and corners they ask of the animation must be the same as before. The source must show that no row sets the animation up itself.
- **What had to go** (`static.mjs`): props are looked for where a type declares them or an element is given them, so a local variable of the same name doesn't count.
- **The project's own tests** for lists and rows run in the base's version, then the tests the change adds or edits, then the type check. The old pressable's test only runs if the change kept that file.
- **The real change** is taken at its last merge, seven weeks after the base. By then another pull request ([#100015](https://github.com/Expensify/App/pull/100015)) had taken the flash out of the Search rows, so only the source is checked for it there. At the merge of [#101417](https://github.com/Expensify/App/pull/101417) the flash tests pass on the real change too.
- `rightHandSideComponent` has an item of its own, expected and not asked. The plan lists it for deletion, but the issue also says pages need no changes, and three pages passed it. The real change moved those pages to a field on the item.

## Left out

- The names, files and layout of the pieces, and whether selection also travels through the context. The real change's context has no selection.
- Whether the old `BaseListItem` stays as an adapter. The issue allows it for a while.
- The hook's `variant` option. The maintainer had it removed, but the issue sketches it.
- `isRecommended` and the unused props of [#102254](https://github.com/Expensify/App/pull/102254), which came from later issues, and helper files the plan names.
- Paddings and row heights, which reviewers judged from videos. The app needs its own backend and a signed-in account to show most of these rows.
- ESLint, Knip, spelling, React Compiler and performance checks.
