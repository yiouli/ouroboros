// A run's evidence folder keeps every file private, whatever mode its source had: a file copied in
// from the target and one the target wrote straight into the folder end up 0600, like one the run
// writes itself, since a log or a screenshot can hold what a person would not post.
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvidenceFolder } from "../src/index.js";

const mode = (p: string) => statSync(p).mode & 0o777;

describe("the evidence folder's file modes", () => {
  it("makes a file it adopts from the target 0600, while the source keeps its own mode", () => {
    const root = mkdtempSync(join(tmpdir(), "evidence-mode-"));
    const src = join(root, "shot.png");
    writeFileSync(src, "png");
    chmodSync(src, 0o664);
    const out = new EvidenceFolder(join(root, "out"));
    const path = out.adopt("screenshot", src);
    expect(mode(join(out.dir, path))).toBe(0o600);
    expect(mode(src)).toBe(0o664);
  });

  it("makes a file the target wrote straight into the folder 0600 once it is claimed", () => {
    const root = mkdtempSync(join(tmpdir(), "evidence-mode-"));
    const out = new EvidenceFolder(join(root, "out"));
    writeFileSync(join(out.dir, "results.json"), "{}");
    chmodSync(join(out.dir, "results.json"), 0o664);
    out.claim("report", "results.json");
    expect(mode(join(out.dir, "results.json"))).toBe(0o600);
  });

  it("keeps a file it writes over 0600, when the file was there with another mode", () => {
    const root = mkdtempSync(join(tmpdir(), "evidence-mode-"));
    const out = new EvidenceFolder(join(root, "out"));
    writeFileSync(join(out.dir, "log.txt"), "old");
    chmodSync(join(out.dir, "log.txt"), 0o644);
    out.write("log", "log.txt", "new");
    expect(mode(join(out.dir, "log.txt"))).toBe(0o600);
  });
});
