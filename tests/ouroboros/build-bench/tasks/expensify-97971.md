# [Due for payment 2026-10-18] [$1000] [Tracking] SelectionList ListItem - Composition over Configuration

> **Composition over configuration: SelectionList ListItem**
>
> The `ListItem` layer under `SelectionList` carries **33 unique boolean props** (47 declarations; 14 are re-declared across the stacked prop types) and is rendered on **155 call sites**, spread across two list components (`SelectionList` and `SelectionListWithSections`).
>
> Since we're actively decomposing large components in the codebase, it's a solid next candidate — the 15 live variants (`UserListItem`, `InviteMemberListItem`, `CardListItem`, …) copy-paste the same content recipes over and over (title 7×, alternate text 6×, avatar-with-focus/hover-border 2×, `rightElement` + focus context 2×, right caret 3×), and the Search result rows (`TaskListItem`, `ChatListItem`) each hand-roll their own animated-highlight style bundle.
>
> **Proposed direction**
>
> The interface should be granular (flexibility for the custom rows — Search results, split editors), with the existing variants acting as presets covering most of the app. The 155 call sites need **zero code changes** — variants just become thin wiring over shared primitives, so every styling/a11y fix lands once and reaches all of them.
>
> State sharing works like the decomposed `Button` (see #83762): hover/focus/selection reaches primitives through row context, which is also what lets the render-prop children go away. Sketch:
>
> ```tsx
> // Preset — the ~90% case: pages keep passing a variant, completely unchanged
> <SelectionList ListItem={UserListItem} ... />
>
> // Granular — full control for custom rows (e.g. Search results)
> <ListItem.Pressable item={item} onSelectRow={onSelectRow}>
>     <ListItem.Row style={rowStyle}>
>         <ListItem.Avatar reportID={item.reportID} />
>         <ListItem.TextColumn>
>             <ListItem.Title text={item.text} />
>             <ListItem.Subtitle text={item.alternateText} />
>         </ListItem.TextColumn>
>         <ListItem.RBRIndicator brickRoadIndicator={item.brickRoadIndicator} />
>         <ListItem.RightCaret />
>     </ListItem.Row>
> </ListItem.Pressable>
>
> // Style bundle — replaces the ~18 lines of copied highlight wiring per Search row with one hook call
> const {pressableStyle, pressableWrapperStyle} = useListItemHighlight({shouldHighlight, isSelected, variant: 'searchTable', isLargeScreenWidth, isLastItem});
> ```
>
> The existing `<BaseListItem>` / `<SelectableListItem>` APIs stay as-is during the migration (eventually they become thin adapters over the composed core), so nothing has to move at once. The prop surface shrinks along the way (what survives is item data, not config), and follow-ups can cut 1–3 boilerplate props from most call sites.
>
> **Related:** #83762 (Button — Composition over Configuration)
>
> cc @mountiny @roryabraham
>
> _Reported in [Slack](https://expensify.slack.com/archives/C08CZDJFJ77/p1786020051975479)._

<details><summary>Issue Owner</summary>Current Issue Owner: @truph01</details>

## Comments

### mountiny (2026-08-06)

$1000 for the entire decomposition https://expensify.slack.com/archives/C02NK2DQWUX/p1786020653440889

### jmusial (2026-08-11)

@mountiny PR split for sub issues. After PR 6 I'll reassess and there should be couple PRs of cleaning up redundant props


### PR 1 — Core + `SearchQueryListItem`

- **Migrates:** `SearchQueryListItem`.
- **Components needed:** `ListItem.Pressable`, `Row`, `Title`, `Subtitle`, `RBRIndicator`, `ListItemFocusContext` + `useListItemFocus`.
- **Implementation details:**
  - `Pressable` = `OfflineWithFeedback` + `PressableWithFeedback`, press/hover/focus/a11y, zero layout; a11y extracted to `utils/getListItemAccessibilityProps.ts`.
  - Widen `ListItemFocusContext` to `{isFocused?, isFocusVisible?, isHovered?}` and switch `MemberRightIcon`.
  - Side quests: extract `useListItemHighlight` and convert `TaskListItem`, `ChatListItem`; delete `TableListItem` (dead code, referenced only by `types.ts`).

### PR 2 — `SelectableListItem` adapter + `BaseSelectListItem` + `TravelDomainListItem` + `CardListItem`

- **Migrates:** `BaseSelectListItem` / `SingleSelectListItem`, `TravelDomainListItem`, `CardListItem`. `SingleSelectWithAvatarListItem`.
- **Components needed:** `SelectableListItem` adapter (checkbox/radio via `ListSelectionButton`, role derived from `canSelectMultiple`, composed on `ListItem.Pressable`); `TextColumn`.
- **Deletes:** `components/ListCheckbox.tsx`, `components/ListRadioButton.tsx` — pure role-fixing wrappers; callers pass `role={CONST.ROLE.CHECKBOX}` / `{CONST.ROLE.RADIO}` on `ListSelectionButton` directly.
- **Implementation details:**
  - Multiline: `styles.preWrap` + inline `{paddingLeft}`; muted: `styles.colorMuted`; subtitle `maxWidth` via `style`.

### PR 3 — `CompactAvatar` + multi-select rows

- **Migrates:** `MultiSelectListItem`, `UserSelectionListItem`.
- **Components needed:** `CompactAvatar`.
- **Implementation details:**
  - Renders pre-resolved `item.icons` entry; `AVATAR_SIZE.X_SMALL`, mention-suggestion container styles.

### PR 4 — Avatar resolvers + `UserListItem` family

- **Migrates:** `UserListItemContent`, `UserListItem`, `BareUserListItem`, `InviteMemberListItem`.
- **Components needed:** `ReportAvatar`, `UserAvatar`, `WorkspaceAvatar`, `RightCaret`.
- **Implementation details:**
  - `item.rightElement` renders as plain child; no `RightElement` primitive.
  - `UserListItemContent` drops `isFocused`, `isFocusVisible`, `hovered`, `shouldDisableHoverStyle` props; hosts pass it as plain child instead of render-prop.
  - Drift fixes: avatar focus border via context `isFocusVisible`; caret hover fill via `getButtonState`, gated by `shouldDisableHoverStyle` through context; `MemberRightIcon` badge on visual focus.

### PR 5 — Sweep and flag deletion

- **Migrates:** the full residue, enumerated — `SpendCategorySelectorListItem`, `SpendRuleListItem`, `SplitListItem` (the three remaining direct `BaseListItem` wrappers). Nothing else is left: every other `ValidListItem` entry lands in PRs 1-5 or is covered transitively.
- **Components needed:** none new.
- **Implementation details:**
  - `SplitListItem` migrates its pressable/layout like any variant; only its highlight stays on raw `useAnimatedHighlightStyle`.
  - Each flag dies with its last consumer: `shouldDisplayRBR`, prop-level `shouldShowRightCaret` (item-level flag from `useConfirmationSections.ts` stays), `rightHandSideComponent`, `FooterComponent`, `wrapperStyle`/`testID` forwarding.
  - `ListItem/types.ts` reduction; drop render-prop compat.

### PR 6 — Search-row highlight conversions

- **Migrates:** nothing — highlight wiring only.
- **Converts:** `TransactionListItemWide`, `TransactionListItemNarrow`, `TransactionGroupListItem`, `ExpenseReportListItem`.
- **Components needed:** three new `useListItemHighlight` params. (It depends on PR 1 alone and can land any time after it.)
- **Implementation details:**
  - These four are Search rows with no relation to the `SelectionList`

### mountiny (2026-08-11)

I will let @roryabraham handle this 🙌

### roryabraham (2026-08-11)

@MelvinBot create sub-issues for each of the PR 6 phases @jmusial listed in his previous comment. Assign each to @jmusial, @truph01, and myself @roryabraham. Label the issues for PRs 1-2 Daily, 3-6 Weekly

### MelvinBot (2026-08-11)

Created 6 sub-issues for `jmusial`'s [PR split](https://github.com/Expensify/App/issues/97971#issuecomment-5253074090), each assigned to `jmusial`, `truph01`, and `roryabraham`, and linked as sub-issues of this tracking issue:

| PR | Sub-issue | Label |
|----|-----------|-------|
| PR 1 — Core + `SearchQueryListItem` | Expensify/App#98358 | `Daily` |
| PR 2 — `SelectableListItem` adapter + `BaseSelectListItem` + `TravelDomainListItem` + `CardListItem` | Expensify/App#98359 | `Daily` |
| PR 3 — `CompactAvatar` + multi-select rows | Expensify/App#98360 | `Weekly` |
| PR 4 — Avatar resolvers + `UserListItem` family | Expensify/App#98361 | `Weekly` |
| PR 5 — Sweep and flag deletion | Expensify/App#98362 | `Weekly` |
| PR 6 — Search-row highlight conversions | Expensify/App#98363 | `Weekly` |
