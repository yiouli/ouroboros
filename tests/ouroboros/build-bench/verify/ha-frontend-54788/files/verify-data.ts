// Fixed data for the checks, put on top of the project's own end-to-end test app (test/e2e/app). Every page gets three
// or four rows whose names no other row has, so the checks can say which rows a page shows and in which order.
const AREAS = { kitchen: "ground", living_room: "ground", bedroom: "upstairs" };
const now = () => new Date().toISOString();

const entry = (entity_id: string, platform: string, extra: Record<string, unknown> = {}) => ({
  config_entry_id: null, config_subentry_id: null, device_id: null, area_id: null, disabled_by: null, id: entity_id,
  name: null, icon: null, labels: [], categories: {}, hidden_by: null, entity_category: null, has_entity_name: false,
  options: {}, created_at: 1, modified_at: 1, entity_id, platform, unique_id: entity_id, ...extra,
});

// The four rows of the automations, scripts, scenes and helpers tables
const ROWS = [
  { key: "alder", name: "Alder", kind: "routine", area: "kitchen", label: "vacation", category: "cat_a", device: "dev_a", assist: true },
  { key: "birch", name: "Birch", kind: "routine", area: "living_room", label: "night", category: "cat_b", device: "dev_b", assist: false },
  { key: "cedar", name: "Cedar", kind: "plan", area: "bedroom", label: "guests", category: "cat_c", device: "dev_c", assist: false },
  { key: "dogwood", name: "Dogwood", kind: "plan", area: null, label: null, category: null, device: null, assist: false },
];
const HELPER_DOMAIN = { alder: "timer", birch: "counter", cedar: "input_boolean", dogwood: "counter" };

const device = (id: string, name: string, manufacturer: string, config: string, area_id: string | null, extra = {}) => ({
  config_entries_subentries: {}, connections: [], identifiers: [], model_id: null, labels: [], sw_version: null,
  hw_version: null, serial_number: null, via_device_id: null, name_by_user: null, disabled_by: null,
  configuration_url: null, parent_device_id: null, created_at: 0, modified_at: 0, entry_type: null, model: "Model",
  id, name, manufacturer, config_entries: [config], primary_config_entry: config, area_id, ...extra,
});
const DEVICES = [
  device("dev_a", "Alder widget", "Zeta", "mock-hue", "kitchen", { labels: ["vacation"] }),
  device("dev_b", "Birch widget", "Acme", "mock-sonos", "living_room", { labels: ["night"] }),
  device("dev_c", "Cedar probe", "Beta", "mock-hue", "bedroom", { labels: ["guests"] }),
];

export const verifyData = (hass: any) => {
  hass.config.components.push(
    ...["automation", "script", "scene", "backup", "blueprint", "application_credentials", "tag", "marketplace", "conversation", "logbook", "repairs"]
      .filter((c) => !hass.config.components.includes(c))
  );

  hass.updateHass({ panels: { ...hass.panels, _my_redirect: { component_name: "my", icon: null, title: null, config: null, url_path: "_my_redirect" },
    marketplace: { component_name: "marketplace", icon: null, title: null, config: null, url_path: "marketplace" } } });

  const floors = Object.fromEntries(["ground", "upstairs"].map((id, level) => [id, {
    floor_id: id, name: id === "ground" ? "Ground floor" : "Upstairs", level, icon: null, aliases: [], created_at: 0, modified_at: 0 }]));
  const areas = Object.fromEntries(Object.entries(AREAS).map(([id, floor_id]) => [id, {
    area_id: id, name: id.replace("_", " "), floor_id, icon: null, temperature_entity_id: null, humidity_entity_id: null,
    aliases: [], labels: [], picture: null, created_at: 0, modified_at: 0 }]));
  hass.mockWS("config/floor_registry/list", () => Object.values(floors));
  hass.mockWS("config/area_registry/list", () => Object.values(areas));
  hass.mockWS("config/device_registry/list", () => DEVICES);
  hass.updateHass({ floors, areas, devices: { ...hass.devices, ...Object.fromEntries(DEVICES.map((d) => [d.id, d])) } });

  hass.mockWS("config/label_registry/list", () => [["vacation", "Vacation", 30], ["night", "Night", 10], ["guests", "Guests", 20]].map(
    ([label_id, name, t]) => ({ label_id, name, color: null, icon: null, description: null, created_at: 1.7e9 + Number(t), modified_at: 1.7e9 })));
  let categories = [["cat_a", "Alpha"], ["cat_b", "Beta"], ["cat_c", "Gamma"]].map(([category_id, name]) => ({ category_id, name, icon: null }));
  hass.mockWS("config/category_registry/list", () => [...categories]);
  hass.mockWS("config/category_registry/delete", ({ category_id }: any) => {
    categories = categories.filter((c) => c.category_id !== category_id);
    hass.mockEvent("category_registry_updated");
    return null;
  });

  // Entities and their registry entries
  const states: any[] = [], registry: any[] = [];
  const add = (entity_id: string, friendly_name: string, state: string, platform: string, extra: any = {}, attributes: any = {}) => {
    states.push({ entity_id, state, attributes: { friendly_name, ...attributes } });
    registry.push(entry(entity_id, platform, extra));
  };
  ROWS.forEach((r, i) => {
    const common = (scope: string) => ({
      area_id: r.area, labels: r.label ? [r.label] : [], categories: r.category ? { [scope]: r.category } : {},
      options: { conversation: { should_expose: r.assist }, "cloud.alexa": { should_expose: false }, "cloud.google_assistant": { should_expose: false } },
    });
    const last_triggered = new Date(Date.now() - [3, 1, 2, 4][i] * 3600e3).toISOString();
    add(`automation.${r.key}`, `${r.name} ${r.kind}`, i % 2 ? "off" : "on", "automation", common("automation"), { id: r.key, last_triggered });
    add(`script.${r.key}`, `${r.name} ${r.kind}`, "off", "script", common("script"), { last_triggered });
    add(`scene.${r.key}`, `${r.name} ${r.kind}`, last_triggered, "homeassistant", common("scene"), { id: r.key });
    add(`${HELPER_DOMAIN[r.key as "alder"]}.${r.key}`, `${r.name} ${r.kind}`, "off", HELPER_DOMAIN[r.key as "alder"], common("helpers"), { editable: true });
  });
  const lamp = (key: string, domain: string, platform: string, config: string, dev: string, label: string, area: string, assist = false) =>
    add(`${domain}.${key}_thing`, `${key[0].toUpperCase()}${key.slice(1)} ${key === "cedar" ? "probe" : "widget"}`, "on", platform, {
      config_entry_id: config, device_id: dev, labels: [label], area_id: area, options: { conversation: { should_expose: assist } } });
  lamp("alder", "light", "hue", "mock-hue", "dev_a", "vacation", "kitchen", true);
  lamp("birch", "sensor", "sonos", "mock-sonos", "dev_b", "night", "living_room");
  lamp("cedar", "light", "hue", "mock-hue", "dev_c", "guests", "bedroom");
  [["alder", "remote", "emitter"], ["birch", "remote", "receiver"], ["cedar", "blaster", "emitter"]].forEach(([key, kind, device_class]) => {
    const name = `${key[0].toUpperCase()}${key.slice(1)} ${kind}`;
    add(`infrared.${key}`, name, now(), "demo", {}, { device_class });
    add(`radio_frequency.${key}`, name, now(), "demo");
  });
  hass.addEntities(states);
  const byId = Object.fromEntries(registry.map((e) => [e.entity_id, e]));
  hass.updateHass({ entities: { ...hass.entities, ...Object.fromEntries(registry.map((e) => [e.entity_id, {
    ...hass.entities[e.entity_id], platform: e.platform, labels: e.labels, area_id: e.area_id ?? undefined, device_id: e.device_id ?? undefined }])) } });
  hass.mockWS("config/entity_registry/list", () => [...registry]);
  hass.mockWS("config/entity_registry/get_entries", ({ entity_ids }: any) =>
    Object.fromEntries(entity_ids.map((id: string) => [id, { capabilities: {}, aliases: [], ...(byId[id] ?? entry(id, "demo")) }])));
  hass.mockWS("entity/source", () => Object.fromEntries(registry.map((e) => [e.entity_id, { domain: e.platform }])));
  hass.mockWS("homeassistant/expose_entity/list", () => ({ exposed_entities: {
    "light.alder_thing": { conversation: true, "cloud.alexa": false, "cloud.google_assistant": false },
    "sensor.birch_thing": { conversation: false, "cloud.alexa": true, "cloud.google_assistant": false },
    "light.cedar_thing": { conversation: false, "cloud.alexa": true, "cloud.google_assistant": true } } }));

  // What is related to a device, an area, a floor, an entity or a blueprint. A test can make one lookup slow.
  hass.mockWS("search/related", async ({ item_type, item_id }: any) => {
    const delay = (window as any).__verifyDelays?.[item_id];
    if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
    const rows = ROWS.filter((r) =>
      item_type === "device" ? r.device === item_id : item_type === "area" ? r.area === item_id
        : item_type === "floor" ? r.area && AREAS[r.area as "kitchen"] === item_id
          : item_type === "entity" ? item_id === `light.${r.key}_thing` : /blueprint/.test(item_type) ? r.key === "birch" : false);
    const ids = (domain: string) => rows.map((r) => `${domain}.${r.key}`);
    if (item_type === "automation_blueprint") return { automation: ids("automation") };
    if (item_type === "script_blueprint") return { script: ids("script") };
    const things = registry.filter((e) => /_thing$/.test(e.entity_id) && rows.some((r) => e.entity_id.includes(r.key))).map((e) => e.entity_id);
    return { automation: ids("automation"), script: ids("script"), scene: ids("scene"),
      entity: [...rows.map((r) => `${HELPER_DOMAIN[r.key as "alder"]}.${r.key}`), ...things],
      device: DEVICES.filter((d) => rows.some((r) => r.device === d.id)).map((d) => d.id) };
  });

  hass.mockWS("tag/list", () => [
    { id: "t-1", name: "Alder tag", last_scanned: "2026-10-02T10:00:00Z" }, { id: "t-2", name: "Birch tag", last_scanned: "2026-10-01T10:00:00Z" },
    { id: "t-3", name: "Cedar badge", last_scanned: "2026-10-03T10:00:00Z" }]);
  const user = (name: string, username: string, group: string) => ({ id: username, username, name, is_owner: false, is_active: true,
    system_generated: false, local_only: false, group_ids: [group], credentials: [{ type: "homeassistant" }] });
  hass.mockWS("config/auth/list", () => [user("Alder person", "zoe", "system-admin"), user("Birch person", "yan", "system-users"), user("Cedar guest", "xia", "system-users")]);
  const dashboard = (id: string, title: string, mode: string) => ({ id, url_path: `${id}-dash`, title, icon: "mdi:home", mode, require_admin: false,
    show_in_sidebar: false, ...(mode === "yaml" && { filename: `${id}.yaml` }) });
  hass.mockWS("lovelace/dashboards/list", () => [dashboard("alder", "Alder board", "storage"), dashboard("birch", "Birch board", "yaml"), dashboard("cedar", "Cedar view", "storage")]);
  hass.mockWS("lovelace/resources", () => [{ id: "1", type: "module", url: "/local/alder-card.js" }, { id: "2", type: "css", url: "/local/birch-card.css" }, { id: "3", type: "module", url: "/local/cedar-row.js" }]);
  hass.mockWS("application_credentials/list", () => [["alder", "spotify"], ["birch", "google"], ["cedar", "netatmo"]].map(([id, domain]) => ({
    id, domain, client_id: `${id}-client`, client_secret: "x", name: `${id[0].toUpperCase()}${id.slice(1)} ${id === "cedar" ? "key" : "credential"}` })));
  hass.mockWS("application_credentials/config", () => ({ integrations: {} }));

  const script = { domain: "script", name: "Birch plan", author: "x" };
  hass.mockWS("blueprint/list", ({ domain }: any) => domain === "script"
    ? { "verify/birch.yaml": { metadata: { ...script, input: {} } } }
    : { "verify/alder.yaml": { metadata: { ...script, domain, name: "Alder plan", input: {} } }, "verify/cedar.yaml": { metadata: { ...script, domain, name: "Cedar recipe", input: {} } } });

  const backup = (id: string, name: string, days: number, auto: boolean, agents: string[]) => ({
    backup_id: id, name, date: new Date(Date.now() - days * 86400e3).toISOString(), with_automatic_settings: auto,
    agents: Object.fromEntries(agents.map((a) => [a, { size: days * 1e6, protected: true }])), failed_agent_ids: [], failed_addons: [], failed_folders: [],
    extra_metadata: {}, addons: [], database_included: true, folders: [], homeassistant_included: true, homeassistant_version: "2026.9.0" });
  hass.mockWS("backup/info", () => ({ backups: [backup("b1", "Alder archive", 2, true, ["backup.local"]), backup("b2", "Birch archive", 1, false, ["cloud.cloud"]),
    backup("b3", "Cedar copy", 3, false, ["backup.local"])], agent_errors: {}, agent_error_translations: {}, last_attempted_automatic_backup: now(),
  last_completed_automatic_backup: now(), last_action_event: { manager_state: "idle" }, next_automatic_backup: now(), next_automatic_backup_additional: false, state: "idle" }));

  const callWS = hass.callWS;
  const hardware = (name: string, subsystem: string) => ({ attributes: {}, by_id: null, children: [], dev_path: `/dev/${subsystem}-${name}`, name, subsystem, sysfs: `/sys/${name}` });
  hass.updateHass({ callWS: (msg: any) => msg.type === "supervisor/api" && msg.endpoint === "/hardware/info"
    ? Promise.resolve({ devices: [hardware("alder-port", "tty"), hardware("birch-port", "input"), hardware("cedar-disk", "block")] }) : callWS(msg) });

  const statistic = (key: string, unit: string, source: string) => ({ statistic_id: `${source}:${key}`, source, name: `${key[0].toUpperCase()}${key.slice(1)} ${key === "cedar" ? "total" : "usage"}`,
    statistics_unit_of_measurement: unit, has_sum: false, mean_type: 1, unit_class: null });
  hass.mockWS("recorder/list_statistic_ids", () => [statistic("alder", "kWh", "tibber"), statistic("birch", "L", "opower"), statistic("cedar", "m", "tibber")]);
  hass.mockWS("recorder/validate_statistics", () => ({}));

  const discovery = (type: string, add: unknown[]) => hass.mockWS(type, (_msg: any, _hass: any, onChange: any) => { setTimeout(() => onChange?.({ add }), 0); return () => undefined; });
  discovery("dhcp/subscribe_discovery", [["AA0000000001", "alder-host", "10.0.0.3"], ["AA0000000002", "birch-host", "10.0.0.2"], ["AA0000000003", "cedar-box", "10.0.0.1"]]
    .map(([mac_address, hostname, ip_address]) => ({ mac_address, hostname, ip_address })));
  discovery("ssdp/subscribe_discovery", [["Alder speaker", "urn:c", "http://10.0.0.1/"], ["Birch speaker", "urn:b", "http://10.0.0.1/"], ["Cedar router", "urn:a", "http://10.0.0.2/"]]
    .map(([name, ssdp_st, ssdp_location]) => ({ name, ssdp_st, ssdp_location, ssdp_usn: name, upnp: {}, ssdp_nt: null, ssdp_udn: null, ssdp_ext: null, ssdp_server: null, ssdp_headers: {}, ssdp_all_locations: [], x_homeassistant_matching_domains: [] })));
  discovery("zeroconf/subscribe_discovery", [["Alder printer", "_ipp._tcp.local.", 30], ["Birch printer", "_http._tcp.local.", 20], ["Cedar tv", "_http._tcp.local.", 10]]
    .map(([name, type, port]) => ({ name: `${name}.${type}`, type, port, properties: {}, ip_addresses: ["10.0.0.1"] })));
  hass.mockWS("radio_frequency/list", () => ({ transmitters: ["alder", "birch", "cedar"].map((key) => ({ entity_id: `radio_frequency.${key}`,
    device_id: null, config_entry_id: "x", supported_frequency_ranges: [[433920000, 433920000]], supported_modulations: ["OOK"] })) }));
  hass.mockWS("zha/groups", () => [["Alder lights", 3], ["Birch lights", 1], ["Cedar plugs", 2]].map(([name, group_id]) => ({ name, group_id, members: [] })));
  hass.mockWS("zwave_js/get_provisioning_entries", () => ["11111-alder-x", "33333-birch-x", "22222-cedar-y"].map((dsk) => ({ dsk, securityClasses: [0], status: 0 })));

  hass.mockWS("system_log/list", () => [["Alder sensor failed", "alder"], ["Birch light timed out", "birch"]].map(([message, name], i) => ({
    name: `homeassistant.components.${name}`, message: [message], level: "error", source: [`components/${name}/x.py`, 1], exception: "", count: 1,
    timestamp: Date.now() / 1000 - i * 60, first_occurred: Date.now() / 1000 - i * 60 })));
};
