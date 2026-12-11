# [Due for payment 2026-07-30] [Tracking] Remove OptionListContextProvider and migrate all consumers to useFilteredOptions

## Problem

`OptionListContextProvider` recalculates options in the background on every personal details or reports change, causing lag across the app. [PR #74071](https://github.com/Expensify/App/pull/74071) demonstrated a better pattern using `useFilteredOptions`, which only computes options when a screen is mounted and visible.

Key benefits of `useFilteredOptions` over `OptionListContextProvider`:
- **No background recalculations** -- options are only computed when the screen is mounted/enabled
- **Smart pre-filtering** -- sorts reports by `lastVisibleActionCreated` and limits to top N (default 500)
- **Pagination support** -- `loadMore` / `hasMore` for incremental loading
- **Per-screen control** -- each consumer manages its own lifecycle via `enabled` config

## Solution

Migrate all remaining consumers of `useOptionsList` to `useFilteredOptions`, then remove the `OptionListContextProvider` entirely.

### Migration Pattern

Follow the approach from [PR #74071](https://github.com/Expensify/App/pull/74071) (NewChatPage migration):
1. Replace `useOptionsList()` with `useFilteredOptions({ enabled: didScreenTransitionEnd, ... })`
2. Replace `areOptionsInitialized` checks with `isLoading` from `useFilteredOptions`
3. Replace `options` usage -- output is now `OptionList | null` (null when loading)
4. Remove any `shouldInitialize` logic (replaced by `enabled` config)
5. Test the full user flow on all platforms

## Sub-Issues

### Phase 1 -- Simple migrations (good for community contributors)
- [ ] #82181 Migrate ShareTab.tsx
- [ ] #82182 Migrate UserSelectPopup.tsx
- [ ] #82183 Migrate IOURequestEditReportCommon.tsx
- [ ] #82184 Migrate TroubleshootPage.tsx (special case -- only uses `resetOptions`)

### Phase 2 -- Medium migrations
- [ ] #82185 Migrate RoomInvitePage.tsx
- [ ] #82186 Migrate SearchRouter.tsx
- [ ] #82187 Migrate SearchAutocompleteList.tsx
- [ ] #82188 Migrate SearchFiltersChatsSelector.tsx
- [ ] #82189 Migrate SearchFiltersParticipantsSelector.tsx
- [ ] #82190 Migrate MoneyRequestAccountantSelector.tsx

### Phase 3 -- High-impact shared hook
- [ ] #82191 Migrate useSearchSelector.base.ts (indirectly migrates ~10 screens)

### Phase 4 -- Final cleanup (depends on all above)
- [ ] #82192 Remove OptionListContextProvider from AuthScreens.tsx and delete the provider

## Notes

- **`NewChatPage.tsx`** was already migrated in PR #74071 and is not listed above.
- **`useSearchSelector.base.ts`** (#82191) is used by ~10 screens indirectly (MoneyRequestParticipantsSelector, WorkspaceInvitePage, InviteReportParticipantsPage, TaskAssigneeSelectorModal, etc.). Migrating it automatically benefits all indirect consumers.
- **`TroubleshootPage.tsx`** (#82184) is a special case -- it only uses `resetOptions` to clear the cache. Since `useFilteredOptions` reads from Onyx directly, the `resetOptions` call may be unnecessary after migration.
- The final cleanup (#82192) can only be done after **all** other sub-issues are completed.
