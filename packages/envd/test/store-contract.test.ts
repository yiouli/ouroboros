import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore, sqliteStore } from "../src/control/store-sqlite.js";
import { describe, expect, it } from "vitest";
import { harness, jobKinds, WT } from "./fakes.js";
import { storeContract } from "./store-contract.js";

storeContract("SQLite (SEAM-4)", async () => sqliteStore(new SqliteStore(join(mkdtempSync(join(tmpdir(), "contract-")), "env.db"))));

describe("the controller on an asynchronous store (SEAM-4)", () => {
  it("brings an env up, sleeps, wakes and destroys it when every store call answers a turn later", async () => {
    const h = harness({ slowStore: true });
    const up = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect(await h.controller.status(up.id)).toMatchObject({ phase: "ready", servedGeneration: 1, behind: false });
    expect(h.exposer.routes.get(up.id)?.map((r) => r.name)).toEqual(expect.arrayContaining(["web"]));
    await h.controller.sleep(up.id);
    await h.executor.drain();
    expect((await h.controller.status(up.id)).phase).toBe("sleeping");
    await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(up.id)).phase).toBe("ready");
    await h.controller.down(up.id);
    await h.executor.drain();
    expect((await h.controller.status(up.id)).phase).toBe("destroyed");
    expect(jobKinds(h.store, up.id)).toEqual(["provision", "sync", "build", "start", "seed", "sleep", "wake", "start", "seed", "destroy"]);
  });
});
