// The documents the checks open: small GeoJSON layers whose features each carry a date, on an empty map.
const DAY = 86400000, START = Date.UTC(2024, 0, 1);
const date = (day) => new Date(START + day * DAY).toISOString().slice(0, 10);
const RED = [255, 0, 0, 1], BLUE = [0, 0, 255, 1];

const constant = (scheme, value, ...encodings) => ({ encodings, scale: { scheme, params: { value } } });
/** One symbology layer that paints points, lines and areas in one color. */
const paint = (id, color, radius, extra = {}) => ({
  id, ...extra,
  rules: [{ id: `${id}-r`, mappings: [
    constant("constant_rgba", color, "fill-color", "stroke-color", "circle-fill-color", "circle-stroke-color"),
    constant("constant_num", radius, "circle-radius"), constant("constant_num", 12, "stroke-width")] }],
});

const point = (lon, lat) => ({ type: "Point", coordinates: [lon, lat] });
const line = (lon, lat) => ({ type: "LineString", coordinates: [[lon, lat - 6], [lon, lat + 6]] });
const area = (lon, lat) => ({ type: "Polygon", coordinates: [[[lon - 4, lat - 4], [lon + 4, lat - 4], [lon + 4, lat + 4], [lon - 4, lat + 4], [lon - 4, lat - 4]]] });

const DAYS = [0, 69, 171, 235, 364], LONS = [-32, -16, 0, 16, 32];
const row = (shape, lat, more = {}) => DAYS.map((day, i) => ({ name: `${shape.name} ${date(day)}`, day, geometry: shape(LONS[i], lat), at: [LONS[i], lat], properties: { time: date(day), ...more } }));

export const scenes = {
  points: { layers: [paint("a", RED, 10)], features: row(point, 0) },
  shapes: { layers: [paint("a", RED, 10)], features: [...row(line, 12), ...row(area, -12)] },
  // The layer's own condition holds for either of two kinds; a third kind is never drawn.
  guarded: {
    layers: [paint("a", RED, 10, { whenOp: "any", when: [{ type: "fieldEquals", field: "kind", value: "x" }, { type: "fieldEquals", field: "kind", value: "y" }] })],
    features: [...row(point, 12, { kind: "x" }), ...row(point, 0, { kind: "y" }), ...row(point, -12, { kind: "z" }).map((f) => ({ ...f, never: true }))],
  },
  stacked: { layers: [paint("top", BLUE, 6), paint("bottom", RED, 14)], features: row(point, 0) },
  heatmap: { layers: [{ id: "h", preprocess: [{ type: "kde", radius: 14, blur: 6 }], rules: [] }], features: row(point, 0) },
  undated: { layers: [paint("a", RED, 10)], features: [...row(point, 0), { name: "point without a date", day: null, geometry: point(0, 14), at: [0, 14], properties: { kind: "x" } }] },
};

export const LAYER = "11111111-0000-4000-8000-000000000001", SOURCE = "11111111-0000-4000-8000-000000000002";
export const LAYER_NAME = "Dated features";

export const geojson = (scene) => ({ type: "FeatureCollection", features: scene.features.map(({ geometry, properties }) => ({ type: "Feature", geometry, properties })) });

export const project = (scene, renderer, file) => ({
  layerTree: [LAYER],
  layers: { [LAYER]: { name: LAYER_NAME, type: "VectorLayer", visible: true, parameters: { source: SOURCE, opacity: 1, symbologyState: { layers: scene.layers } } } },
  sources: { [SOURCE]: { name: "Dated source", type: "GeoJSONSource", parameters: { path: file } } },
  options: { bearing: 0, pitch: 0, latitude: 0, longitude: 0, zoom: 3, projection: "EPSG:3857", ...(renderer === "maplibre" ? { mapAdapter: "maplibre" } : {}) },
  metadata: {}, stories: {}, schemaVersion: "0.6.0",
});
