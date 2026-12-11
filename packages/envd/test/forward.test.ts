import { once } from "node:events";
import { connect, createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { toCall, USAGE } from "../src/cli.js";
import { LocalTransport } from "../src/runtime/local/local-host.js";
import { harness, SPEC, WT } from "./fakes.js";

describe("pixie-env forward (design §11.1)", () => {
  it("carries a kind: tcp route on an ephemeral local port, reaching the route's service and port in the stack (CLI-3)", async () => {
    const h = harness();
    h.git.write(WT, "compose.env.yaml", SPEC.replace("    api: { service: api, port: 3003 }\n", "    api: { service: api, port: 3003 }\n    db: { service: postgres, port: 5432, kind: tcp }\n"));
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");
    expect(toCall(["forward", st.slug, "db"], WT)).toEqual({ method: "env.forward", params: { env: st.slug, route: "db" } });
    await expect(h.api.handle(h.admin, "env.forward", { env: st.slug, route: "db" })).resolves.toEqual({ route: "db", host: "127.0.0.1", port: 40_001 });
    expect(h.runtime.forwards).toEqual([{ service: "postgres", port: 5432 }]);
    // An http route has a URL already; an unknown one is refused by name.
    await expect(h.api.handle(h.admin, "env.forward", { env: st.slug, route: "web" })).rejects.toThrow(/route web is http/);
    await expect(h.api.handle(h.admin, "env.forward", { env: st.slug, route: "nope" })).rejects.toThrow(/no route nope/);
  });

  it("relays a loopback port to an address only the host reaches, such as a container's (CLI-3)", async () => {
    const echo = createServer((c) => c.pipe(c)).listen(0, "127.0.0.1");
    await once(echo, "listening");
    const port = (echo.address() as { port: number }).port;
    const up = await new LocalTransport().forward(port, "localhost");
    expect(up.host).toBe("127.0.0.1");
    expect(up.port).not.toBe(port);
    const c = connect(up.port, up.host);
    c.write("ping");
    const [data] = await once(c, "data");
    expect(String(data)).toBe("ping");
    c.destroy();
    echo.close();
  });
});

describe("the pixie-env CLI (design §11.1)", () => {
  it("has ls, ssh, forward, usage, audit, retry, token mint, doctor, install-service, mcp-config, lint and run (CLI-2)", () => {
    for (const cmd of ["ls", "ssh ENV", "forward ENV ROUTE", "usage", "audit", "retry ENV", "token mint", "doctor", "install-service", "mcp-config", "lint", "run"]) {
      expect(USAGE).toMatch(new RegExp(`^  ${cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "m"));
    }
    expect(toCall(["ls"], WT).method).toBe("env.list");
    expect(toCall(["usage"], WT).method).toBe("admin.usage");
    expect(toCall(["audit"], WT).method).toBe("admin.audit");
    expect(toCall(["retry", "e"], WT).method).toBe("admin.retry");
    expect(toCall(["token", "mint", "--principal", "user:x"], WT).method).toBe("admin.tokenMint");
    expect(toCall(["forward", "e", "db"], WT).method).toBe("env.forward");
  });
});
