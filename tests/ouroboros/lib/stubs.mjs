// Command stubs for eval scenarios: each logs its calls to <state>/<name>.log and prints a canned answer.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Writes stub executables into <state>/stubs and returns that directory. body is shell after the log line. */
export function stubs(state, defs) {
  const bin = join(state, "stubs");
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(defs))
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$*" >> ${JSON.stringify(join(state, `${name}.log`))}\n${body ?? ""}\n`, { mode: 0o755 });
  return bin;
}

/** The lines a stub logged. */
export const stubLog = (state, name) => (existsSync(join(state, `${name}.log`)) ? readFileSync(join(state, `${name}.log`), "utf8").split("\n").filter(Boolean) : []);

export const verdict = (checks) => { const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k); return { pass: !failed.length, detail: failed.length ? `failed: ${failed.join("; ")}` : "ok" }; };
