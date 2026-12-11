/**
 * SdkSecrets while a forced delete finishes (#555, #574): an environment brought up again right after its `down`
 * finds its SSH-key secret "marked for deletion" for a few seconds. Reading it then is reading nothing, and writing
 * it waits until the delete is done.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeSecretsManagerClient, sdkSecretsOn } from "./aws-fakes.js";

describe("a secret still being deleted", () => {
  afterEach(() => vi.useRealTimers());

  it("reads as no secret", async () => {
    const client = new FakeSecretsManagerClient();
    client.values.set("pixie-env/ex-1/envs/env_1/ssh", "{}");
    client.deleting.set("pixie-env/ex-1/envs/env_1/ssh", 1);
    const s = await sdkSecretsOn(client);
    expect(await s.get("pixie-env/ex-1/envs/env_1/ssh")).toBeNull();
  });

  it("is written once the delete has finished, a few seconds on", async () => {
    vi.useFakeTimers();
    const client = new FakeSecretsManagerClient();
    client.deleting.set("pixie-env/ex-1/envs/env_1/ssh", 2);
    const s = await sdkSecretsOn(client);
    const put = s.put("pixie-env/ex-1/envs/env_1/ssh", "{\"k\":1}", {});
    await vi.advanceTimersByTimeAsync(10_000);
    await put;
    expect(client.values.get("pixie-env/ex-1/envs/env_1/ssh")).toBe("{\"k\":1}");
  });
});
