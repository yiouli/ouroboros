// The release's stack template (design §13.5): onboarding/account-stack.yaml with what it carries inline put in
// place of its placeholders: install-release.sh in the executor's user-data, the bundled sweeper in each sweeper
// function, and onboarding/sweeper-region.yaml as the StackSet's template. Pure: build:executor and the tests use it.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The compiled sweeper (dist/sweeper/{rules,handler}.js, ES modules) as one CommonJS file, as inline Lambda code is. */
export function inlineSweeper(dir) {
  const strip = (js) => js
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n").filter((l) => !/^\s*\/\//.test(l) && l.trim() !== "").join("\n");
  const cjs = (js) => js
    .replace(/^import \{[^}]*\} from "\.\/rules\.js";\n?/m, "")
    .replace(/^import \{([^}]*)\} from "([^"]+)";/gm, (_m, names, mod) => `const {${names}} = require(${JSON.stringify(mod)});`)
    .replace(/^export (async function|function|const) /gm, "$1 ");
  const code = `${cjs(strip(readFileSync(join(dir, "rules.js"), "utf8")))}\n${cjs(strip(readFileSync(join(dir, "handler.js"), "utf8")))}\nexports.handler = handler;\n`;
  if (/^\s*(import|export) /m.test(code)) throw new Error("the sweeper bundle still has an import or export the inline code can't run");
  return code;
}

const indentOf = (line) => /^ */.exec(line)[0];

/** Replaces the line holding `marker` (and the `extra` lines after it) with `text`, each line at that line's indent. */
function replaceAt(template, marker, text, extra = 0) {
  const lines = template.split("\n");
  const i = lines.findIndex((l) => l.includes(marker));
  if (i < 0) throw new Error(`the template has no ${marker}`);
  const pad = indentOf(lines[i]);
  const body = text.replace(/\n$/, "").split("\n").map((l) => (l ? pad + l : ""));
  lines.splice(i, 1 + extra, ...body);
  return lines.join("\n");
}

/** The two-line ZipFile placeholder of a sweeper function, replaced by the bundle. */
const withSweeper = (template, sweeperJs) => replaceAt(template, "// @SWEEPER_JS@", sweeperJs, 1);

/**
 * Renders the release's account-stack-<version>.yaml. The install script sits in a Fn::Sub string, so every `${`
 * of its own becomes `${!`, which CloudFormation writes back as `${`.
 */
export function renderStack({ template, regionTemplate, installScript, sweeperJs }) {
  if (installScript.includes("PIXIE_INSTALL_RELEASE")) throw new Error("install-release.sh can't hold its heredoc's terminator");
  let out = replaceAt(template, "#@INSTALL_RELEASE_SH@", installScript.replaceAll("${", "${!"));
  out = withSweeper(out, sweeperJs);
  const region = withSweeper(regionTemplate, sweeperJs);
  out = replaceAt(out, "# @SWEEPER_REGION_TEMPLATE@", region, 3);
  if (/@SWEEPER_JS@|@INSTALL_RELEASE_SH@|@SWEEPER_REGION_TEMPLATE@/.test(out)) throw new Error("a placeholder is left in the rendered template");
  return out;
}
