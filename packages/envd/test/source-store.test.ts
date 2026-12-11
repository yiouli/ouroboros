import { describe, expect, it } from "vitest";
import { WorktreeSourceStore } from "../src/agent/source-store.js";
import { FakeGit, WT } from "./fakes.js";

describe("the self-hosted SourceStore (design §5.5)", () => {
  it("returns a registered worktree only while it still hashes to the tree, else source_missing (SEAM-9)", async () => {
    const git = new FakeGit();
    git.addRepo(WT, { "a.txt": "1" });
    const store = new WorktreeSourceStore(git);
    await expect(store.checkout("shop", "key-1", "t")).rejects.toMatchObject({ error: { code: "source_missing" } });
    store.register("key-1", WT);
    const { treeId } = await git.fingerprint(WT, []);
    await expect(store.checkout("shop", "key-1", treeId)).resolves.toEqual({ dir: WT, treeId });
    git.write(WT, "a.txt", "2");
    await expect(store.checkout("shop", "key-1", treeId)).rejects.toMatchObject({ error: { code: "source_missing", retryable: false } });
  });
});
