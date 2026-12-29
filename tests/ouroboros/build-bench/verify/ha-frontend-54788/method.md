# ha-frontend-54788: table search, filters, sorting and grouping in the URL

## How people judged the real change

The work was 32 PRs merged from 14 to 26 October 2026, nearly all by one maintainer.

- **The PRs.**
  - Shared code: [#54912](https://github.com/home-assistant/frontend/pull/54912) (controller, table layout, Marketplace), #55113
    (Marketplace My links), #55115 (agent skill), #55144 (links are shown, not stored), #55169 (filter order), #55176 (params stay
    on their own page), #55218 (slow lookups), #55222 (several categories), #55224 (filter written while a dialog closes).
  - Pages: #55105 (Entities), #55106 (Helpers), #55107 (Devices), #55098 (logs), #55171 (Automations), #55172 (Scripts), #55173
    (Scenes), #55166 (Blueprints), #55134 (Labels), #55133 (Tags), #55135 (Users), #55136 (Dashboards, resources), #55137
    (Backups), #55143 (Application credentials), #55193 (Hardware), #55175 (Expose), #55219 (Statistics), #55225 (Integrations).
  - Integration panels: #55174 (Bluetooth), #55195 (DHCP, SSDP, Zeroconf), #55194 (ZHA groups), #55216 (Z-Wave), #55217
    (Infrared, Radio frequency).
- **Review.** Each PR needed one maintainer's approval, mostly given without comments. In #54912 a maintainer tried it, first
  reported that sorting and grouping were not in the URL, then "Works now". In
  [#55194](https://github.com/home-assistant/frontend/pull/55194) a reviewer opened a link in the project's mocked app, typed in
  the search box, read the URL and the order of the rows, and compared with the version before, which ignored the params.
  A review bot found most of the flaws that were fixed before merging: `?category=a,b` matched only the first
  ([#55106](https://github.com/home-assistant/frontend/pull/55106#discussion_r4324846003)), params lost on the redirect to a default page
  ([#55107](https://github.com/home-assistant/frontend/pull/55107#discussion_r4324850757)), grouping by domain missing from the URL
  ([#55105](https://github.com/home-assistant/frontend/pull/55105#discussion_r4324852898)), and another app's log keeping the old search
  ([#55098](https://github.com/home-assistant/frontend/pull/55098#discussion_r4326063245)).
- **Tests.** Unit tests of the controller and of each page's reading and writing of params, and of the Marketplace pages.
- **CI.** ESLint, Prettier, types, lit-analyzer, unit tests, end-to-end tests and builds.
- **Proof.** Screenshots of nearly every page with the URL that gives them, often before and after.
- **Later fixes.** The first pages merged stored what a link showed over the user's own choices, corrected in
  [#55144](https://github.com/home-assistant/frontend/pull/55144). Params leaked from Helpers to Integrations, corrected in
  [#55176](https://github.com/home-assistant/frontend/pull/55176). A deleted category stayed in the URL
  ([#55221](https://github.com/home-assistant/frontend/issues/55221)), corrected in the last PR,
  [#55224](https://github.com/home-assistant/frontend/pull/55224). The real change is taken at that merge. Nothing was reverted.

## How the case is verified

`setup.sh` builds the project's own end-to-end test app, which is the real app on mocked data, with the fixed rows of
`files/verify-data.ts` and with real paths instead of the demo's hash paths. The change's own edits to that test app are not used.
`files/checks.mjs` drives it in a browser as the reviewers did: it types a search, picks a sort order, a grouping or a filter from
the page, reads the URL, and opens that URL in a second browser with nothing stored, which must show the same rows. Names in the
URL are compared only where the task gives them. For the rest, such as a column's name in `sort`, any name that works both ways
passes.

The type check must pass on the whole project, and ESLint, Prettier and lit-analyzer on the files the change touches. The
unit tests the change brings must pass, and so must the base's tests for URLs, navigation, layouts, components, the
Marketplace and the settings pages. Left out of those are the two files that pin the Marketplace's old helper names
(`dashboard`, `dashboard-repositories`), the tests of the exact text of Discover's See all links, which the browser check
follows instead, and five files that fail on the real change because of unrelated work merged in the same weeks
(`dialog-live-log`, `matter-network-data`, `ha-control-number-buttons`, `ha-tab`, `ha-form-conditions`).

The task says the Integrations page "still needs research". Its check asks only for `search`, whose meaning the task fixes.

## Left out

- LoRaWAN, both items: the panel does not exist at the base. The same goes for the logs' `integration` filter.
- The my.home-assistant.io repository, and My links for pages other than the Marketplace and the logs.
- Default sorting and grouping in the URL. The task says to leave defaults out, but the real change writes a page's default sorting
  and grouping. Both ways pass.
- The Integrations page's `status` param, and the name of the param for the logs' raw view.
- Whether a page opened without params adds the stored choices to its URL. The real change does.
- Names of classes, files and attributes the task mentions, such as `QueryParamsController` and `sync-url`.
- Remembering the logs page's search ([#55399](https://github.com/home-assistant/frontend/pull/55399)), a later feature.
