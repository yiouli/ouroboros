# Keep data table search, filters, sorting and grouping in the URL

### Description

- Data tables read some filters from the URL on load (`?area=`, `?device=`, `?label=` and so on), but nothing changed in the UI is written back. A filtered or sorted table can't be shared, bookmarked or reloaded as it was.
- Make the URL follow the table: search, filters, sorting and grouping are written to the query string as they change, and read from it on load and on navigation.
- Opt in per page, since some pages already use query params for other things (for example `?domain=` starting the add flow on Integrations and Helpers).

Params:

- `search`: search text. Logs and app logs move from `?filter=` to `?search=`, and still accept `filter` for 6 months.
- `sort` and `direction`: `asc` when `direction` is missing.
- `group`: a short public name per groupable column (`type`, `status`, `source`), not the internal column id (`translated_category`).
- Filters keep each page's current keys so existing links and My links keep working. Multiple values are comma separated (`?label=a,b`).
- `assistants` for the voice assistant filter. Entities and Helpers move from `voice_assistant`, and still accept it for 6 months.

Behaviour:

- Writes replace the current history entry, so Back leaves the page instead of undoing each change.
- Search writes are debounced (around 300 ms). Sorting, grouping and filters are written straight away.
- Empty or default values are left out of the URL.
- A param in the URL wins over stored preferences. Without one, stored preferences apply. A link with no table params keeps what was picked before.
- Collapsed groups, column order and hidden columns stay in storage only.

### Additional context

- Typed params helper to reuse: `src/common/url/query-params.ts`
- Search, sorting and grouping live in `src/layouts/hass-tabs-subpage-data-table.ts`, filters live in each page
- Currently Automations, Scripts and Scenes only read their URL filters on first render, so a second link to an open page does nothing
- Marketplace query strings: #54787, closes #54705

### Checklist


Shared:

- [ ] Shared `QueryParamsController` and layout opt-in (`sync-url`) for search, sorting and grouping
  - [ ] Params stay on their own page when a cached page reconnects or the router redirects to a default page
- [ ] Marketplace on the shared controller
  - [ ] Filters picked in another order count as the same
- [ ] Marketplace My links pass `group` through
- [ ] Shared column names for grouping (`entity_domain` for the Domain column, `domain` stays the integration filter)
- [ ] LoRaWAN devices uses `sync-url`
- [ ] Agent skill for URL query params (`ha-frontend-query-params`)
- [ ] Links show their table params without storing them, and pages keep what the user picked (`DataTableSettingsController`)

Pages:

- [ ] Entities, including `voice_assistant` → `assistants`
- [ ] Helpers, including `voice_assistant` → `assistants`
  - [ ] Filters picked in another order count as the same
- [ ] Devices
- [ ] Logs and the app log tab, `filter` → `search`, with `integration` from
  - [ ] My params for the logs page (`search`, raw view)
- [ ] Automations (also fixes filters only being read on first render)
- [ ] Scripts (same, and `?blueprint=` now finds the scripts)
- [ ] Scenes (same)
- [ ] Blueprints
- [ ] Labels
- [ ] Tags
- [ ] Users
- [ ] Dashboards
- [ ] Dashboard resources
- [ ] Backups
- [ ] Application credentials
- [ ] Hardware (all hardware)
- [ ] Voice assistants: expose
- [ ] Developer tools: statistics

Integration panels:

- [ ] Bluetooth advertisement monitor
- [ ] Bluetooth connection monitor
- [ ] DHCP
- [ ] SSDP
- [ ] Zeroconf
- [ ] ZHA groups
- [ ] Z-Wave provisioned devices
- [ ] Infrared and Radio frequency devices

Follow-ups:

- [ ] The `ha-filter-*` components that look up related items (blueprints, devices, entities, floors and areas) can apply a stale value when two links land within one lookup. Already on `dev`, now also written to the URL. Noted on. Fixed in.
- [ ] Integrations page (not a data table), which still needs research
- [ ] My links for LoRaWAN
- [ ] Allow several categories (and any other single-pick filters) in automations, scripts and scenes
