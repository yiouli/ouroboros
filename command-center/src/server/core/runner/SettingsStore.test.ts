import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SettingsStore } from "./SettingsStore.ts";

const S1 = "11111111-1111-4111-8111-111111111111";

describe("SettingsStore", () => {
  it("keeps a session's settings across a new store on the same file, with null for the operator's default", () => {
    const file = join(mkdtempSync(join(tmpdir(), "cc-settings-")), "runner.db");
    const first = new SettingsStore(file);
    expect(first.get(S1)).toBeNull();
    first.put(S1, { model: "opus", effort: null, permissionMode: "auto" });
    first.close();
    const second = new SettingsStore(file);
    expect(second.get(S1)).toEqual({ model: "opus", effort: null, permissionMode: "auto" });
    second.put(S1, { model: null, effort: "high", permissionMode: "auto" });
    expect(second.get(S1)).toEqual({ model: null, effort: "high", permissionMode: "auto" });
  });
});
