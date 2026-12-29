# expensify-82193: remove OptionListContextProvider, move every screen to useFilteredOptions

The app kept one shared list of all chats and people, rebuilt in the background whenever any of them changed. The issue asks
for every screen that reads that list to build its own when it opens, and for the shared list to go.

## How people judged the real change

- **The pull requests**, 17 over five months, all under `https://github.com/Expensify/App/pull/`:
  - One screen each: [#82506](https://github.com/Expensify/App/pull/82506) (edit report), [#82490](https://github.com/Expensify/App/pull/82490) (user filter popup), [#82656](https://github.com/Expensify/App/pull/82656) (search router), [#85344](https://github.com/Expensify/App/pull/85344) (room invite), [#82509](https://github.com/Expensify/App/pull/82509) (Share tab), [#85922](https://github.com/Expensify/App/pull/85922) (search suggestions), [#87716](https://github.com/Expensify/App/pull/87716) (accountant), [#88186](https://github.com/Expensify/App/pull/88186) (chats filter).
  - The hook shared by about ten screens: [#90127](https://github.com/Expensify/App/pull/90127), [#91986](https://github.com/Expensify/App/pull/91986), [#92868](https://github.com/Expensify/App/pull/92868), [#93544](https://github.com/Expensify/App/pull/93544), [#94179](https://github.com/Expensify/App/pull/94179) and [#96440](https://github.com/Expensify/App/pull/96440) moved people-only screens to a hook of their own, [#94338](https://github.com/Expensify/App/pull/94338) moved the shared hook itself.
  - The end: [#94883](https://github.com/Expensify/App/pull/94883) deleted the provider, [#95838](https://github.com/Expensify/App/pull/95838) changed the attendee type.
- **Review**: reviewers feared regressions more than anything. They asked whether the new lists miss fields a row uses ([#82506](https://github.com/Expensify/App/pull/82506#discussion_r2810072719)), asked for changes until values handed to the lists were stable ([#82490](https://github.com/Expensify/App/pull/82490)), had the loading state moved into the list ([#82656](https://github.com/Expensify/App/pull/82656#discussion_r2836272410)), and asked that options are not all rebuilt on each key press ([#85922](https://github.com/Expensify/App/pull/85922#discussion_r2965672910)). They also asked whether the signed-in user is still listed ([#90127](https://github.com/Expensify/App/pull/90127#discussion_r3240370865)).
- **Tests**: unit tests came with the hooks ([#90127](https://github.com/Expensify/App/pull/90127), after a reviewer asked, and [#94338](https://github.com/Expensify/App/pull/94338)). [#94883](https://github.com/Expensify/App/pull/94883) removed the provider's own tests.
- **CI**: Jest, the type check, ESLint, spelling, React Compiler and performance checks ran on each pull request ([#94883's checks](https://github.com/Expensify/App/pull/94883/checks)).
- **Proof**: every pull request lists manual steps ("all options are displayed correctly and searching and selecting works fine") with a video on each platform, such as [#82509](https://github.com/Expensify/App/pull/82509).
- **Later fixes**:
  - Typing "You" or "Me" in the From filter no longer found the signed-in user after #82490. This blocked a release ([#83252](https://github.com/Expensify/App/issues/83252), fixed in [#83291](https://github.com/Expensify/App/pull/83291)).
  - The attendee page flashed "at least one attendee" while it loaded after #96440. This blocked a release too ([#97163](https://github.com/Expensify/App/issues/97163), fixed in [#97176](https://github.com/Expensify/App/pull/97176)). The real change is judged at that fix.
  - The default workspace was missing from the participant picker when 500 other chats were newer ([#104373](https://github.com/Expensify/App/issues/104373), fixed in [#104453](https://github.com/Expensify/App/pull/104453), months later).

## How the case is verified

- `setup.sh` installs the node version and packages the checkout asks for.
- `files/verifyScreens.tsx` renders each screen the issue lists, with chats and people in the app's real store and no provider around it, and uses it as the pull requests' manual steps do: rows show, a search narrows them, a press selects. A screen that still reads the provider fails. It looks for what a user sees and for what the screen hands to its parent, never for a hook's name. With the provider put back (`WITH_PROVIDER=1`) the untouched base passes these tests, apart from `waits-for-transition`.
- `waits-for-transition` counts calls of the functions that build option lists before a screen's opening transition ends.
- `old-chats-found` puts 520 chats in front of an old one and searches for it. #82509 made the new list return every chat while searching for this reason.
- `files/verifyApp.tsx` runs the whole signed-in app, opens and closes two screens, then changes a chat and a person. No option list may be built, which is the lag the issue is about.
- `provider-removed` searches `src/` for the old names, comments aside.
- `existing-tests` runs the type check, the tests the change adds or edits, and the base's versions of eleven test files around the touched code (option lists, search, tasks, sidebar, new chat, report previews). Where a change deleted the provider or `createOptionList`, which these files only use to set up, they get a stand-in and the base's function. The new chat test also gets the flag the running app sets on its first load. One test that pins the exact cap of newest chats is skipped, since #104453 loosened the cap. The real change runs its own versions, since it is five months newer.

## Left out

- `OptionListContextProviderTest` tests the deleted provider. The base's `IOURequestEditReportCommonTest` feeds the page through the provider, so it only runs as the change leaves it.
- ESLint, spelling, React Compiler and performance checks, and the phone builds: too slow or tied to the project's own CI.
- The separate hooks and option type for people-only screens, loading more rows on scroll, the new attendee type, and renames: the maintainers' own design.
- Rebuilding on each key press: the hook the issue tells people to use already worked that way, and the reviewers chose to improve it.
- The default workspace hidden by 500 newer chats: the issue itself asks for that limit, and the merged change had the fault for months.
