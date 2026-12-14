import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ObReadError, projectReader } from "./ProjectReader.ts";

/** A stand-in ob that prints `stdout` and exits with `code` for `context browser`, and fails on anything else. */
const fakeOb = (stdout: string, code = 0, stderr = "") => {
  const dir = mkdtempSync(join(tmpdir(), "cc-reader-"));
  const ob = join(dir, "ob");
  writeFileSync(
    ob,
    `#!/bin/sh\n[ "$1 $2" = "context browser" ] || exit 64\nprintf '%s' '${stdout}'\nprintf '%s' '${stderr}' >&2\nexit ${code}\n`,
  );
  chmodSync(ob, 0o755);
  // oxlint-disable-next-line node/no-process-env -- the reader runs ob with this process's environment
  return projectReader({ ob: () => ob, env: process.env, stateDir: dir });
};

describe("projectReader.graph", () => {
  it("answers the address where the Context tab opens Neo4j Browser", async () => {
    const reader = fakeOb(
      '{"url":"https://graph.example.net:7473/browser/?connectURL=bolt%3A%2F%2Fgraph%3A7687"}',
    );
    await expect(reader.graph(tmpdir())).resolves.toEqual({
      url: "https://graph.example.net:7473/browser/?connectURL=bolt%3A%2F%2Fgraph%3A7687",
    });
  });

  it("passes on what ob said when the project has no graph browser set", async () => {
    const reader = fakeOb(
      "",
      2,
      "ob context: no graph browser is set; set OB_GRAPH_BROWSER to its address",
    );
    await expect(reader.graph(tmpdir())).rejects.toBeInstanceOf(ObReadError);
    await expect(reader.graph(tmpdir())).rejects.toThrow(
      "ob context: no graph browser is set; set OB_GRAPH_BROWSER to its address",
    );
  });
});
