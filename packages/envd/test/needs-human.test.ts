import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseClientConfig } from "../src/config.js";
import { SqliteStore } from "../src/control/store-sqlite.js";
import { Api } from "../src/local/api.js";
import { HttpControl } from "../src/local/http-control.js";
import { fileKeychain } from "../src/local/keychain.js";
import { Credentials } from "../src/local/login.js";
import { createLogger } from "../src/log.js";
import { EnvdClient } from "../src/protocol/ipc.js";
import { systemClock } from "../src/protocol/types.js";
import { listen } from "../src/server.js";
import { fakeIdp } from "./fake-idp.js";

describe("a tool call when only a person can renew the sign-in (design §13.3)", async () => {
  const idp = await fakeIdp();
  afterAll(() => idp.close());

  it("RLY-16: env_list over envd's socket fails with needsHuman: run: pixie-env login when the refresh token no longer works", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pixie-nh-"));
    const cfg = parseClientConfig(`mode: client\ncontrol: { url: "http://127.0.0.1:9", org: u-alice }\nidp: { issuer: "${idp.issuer}", clients: { control: envd-client }, login: { redirect_port: 7482 } }\nmachine_id: mch_1\n`);
    const keychain = fileKeychain(join(dir, "keychain"));
    // A session past its end, and a refresh token the identity provider no longer honours.
    await keychain.set("session", JSON.stringify({ token: "pxs_old", expiresAt: Date.now() - 1000 }));
    await keychain.set("control-refresh", "rt_revoked");
    const creds = new Credentials(cfg, { keychain, now: Date.now });
    const control = new HttpControl({ url: cfg.control.url, session: () => creds.session() });
    const store = new SqliteStore(":memory:");
    const api = new Api({ control, tokens: store, clock: systemClock, rpc: {} as never, local: {} as never });
    const socket = join(dir, "envd.sock");
    const server = await listen(api, socket, createLogger({ level: "error" }));
    const { token } = api.mint({ principal: "agent:a", envs: "own", verbs: "agent" }, 1);
    const client = await EnvdClient.connect(socket, token, "mcp");
    try {
      await expect(client.call("env.list", {})).rejects.toMatchObject({ code: "unauthorized", needsHuman: "run: pixie-env login" });
      expect(idp.tokenRequests.some((f) => f.get("grant_type") === "refresh_token" && f.get("refresh_token") === "rt_revoked")).toBe(true);
    } finally {
      client.close();
      await new Promise((r) => server.close(r));
      store.close();
    }
  });
});
