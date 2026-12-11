// Writes schema-history/released.json: the schema's version and each field's type, the baseline the
// discipline test compares the current schema against. Run it when a release is cut.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bundled = join(mkdtempSync(join(tmpdir(), "ob-baseline-")), "schema.mjs");
await build({ entryPoints: [join(here, "../src/schema.ts")], bundle: true, platform: "node", format: "esm", outfile: bundled, logLevel: "error" });
const { FIELDS, SCHEMA_VERSION, typeName } = await import(pathToFileURL(bundled).href);

const fields = Object.fromEntries(Object.entries(FIELDS).map(([k, d]) => [k, typeName(d.type)]).sort((a, b) => a[0].localeCompare(b[0])));
const target = join(here, "../schema-history/released.json");
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify({ schema_version: SCHEMA_VERSION, fields }, null, 2)}\n`);
console.log(`wrote ${target} (schema v${SCHEMA_VERSION}, ${Object.keys(fields).length} fields)`);
