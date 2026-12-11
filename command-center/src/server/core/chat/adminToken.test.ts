import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeAdminToken } from "./adminToken.ts";

describe("writeAdminToken", () => {
  it("writes a new token only the operator's user can read, at each start", () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-admin-"));
    const first = writeAdminToken(dir);
    const file = join(dir, "admin.token");
    expect(readFileSync(file, "utf8").trim()).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(writeAdminToken(dir)).not.toBe(first);
  });
});
