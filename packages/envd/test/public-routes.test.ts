/** Public routes in the record and the status (design §9.5): the spec names the provider, the agent asks per session. */
import { describe, expect, it } from "vitest";
import { FakePublicExposer, harness, SPEC, WT } from "./fakes.js";

const WITH_ROUTE = SPEC.replace("    api: { service: api, port: 3003 }\n", "    api: { service: api, port: 3003 }\n    hooks: { service: api, port: 3003, public: true }\n");
const PIXIE_SPEC = WITH_ROUTE.replace("  build:\n", "  public: { provider: pixie }\n  build:\n");
const PIXIE = () => "ex-1a2b3c4d.public.example.dev";

async function up(h: ReturnType<typeof harness>, pub?: boolean) {
  const st = await h.local.up("user:alice", { worktree: WT, ...(pub === undefined ? {} : { public: pub }) });
  await h.executor.drain();
  return await h.controller.status(st.id);
}

describe("public routes in env_up's status (design §9.5)", () => {
  it("says the project names no provider, even when the agent asks for public access", async () => {
    const h = harness({ pixieDomainOf: PIXIE });
    h.git.write(WT, "compose.env.yaml", WITH_ROUTE);
    const s = await up(h, true);
    expect(s.phase).toBe("ready");
    expect(s.publicRoutes).toEqual([{ route: "hooks", address: null, reason: "no_provider", hint: "The project names no provider of public addresses, and only the developer can choose one: raise a blocker asking whether to name pixie.ai in x-env.public.provider, and don't edit the spec yourself" }]);
  });

  it("says the agent didn't ask, in a project that names pixie", async () => {
    const h = harness({ pixieDomainOf: PIXIE });
    h.git.write(WT, "compose.env.yaml", PIXIE_SPEC);
    expect((await up(h)).publicRoutes).toEqual([{ route: "hooks", address: null, reason: "public_off", hint: "Pass public: true to env_up to give the public routes their addresses" }]);
  });

  it("gives the address when the agent asks, compiles it, empties it when the agent takes it away, and brings the same one back", async () => {
    const h = harness({ pixieDomainOf: PIXIE });
    h.git.write(WT, "compose.env.yaml", PIXIE_SPEC);
    const on = await up(h, true);
    const address = on.publicRoutes?.[0]?.address;
    expect(address).toMatch(/^https:\/\/hooks-[a-z0-9]{10}\.ex-1a2b3c4d\.public\.example\.dev$/);
    expect(h.compiled(on.id).vars.ENV_PUBLIC_URL_hooks).toBe(address);
    const kept = await up(h);
    expect(kept.publicRoutes?.[0]?.address).toBe(address);
    const off = await up(h, false);
    expect(off.publicRoutes?.[0]).toMatchObject({ address: null, reason: "public_off" });
    expect(h.compiled(off.id).vars.ENV_PUBLIC_URL_hooks).toBe("");
    expect((await up(h, true)).publicRoutes?.[0]?.address).toBe(address);
  });

  it("gives the reason the account can't have public addresses", async () => {
    const h = harness({ pixieDomainOf: PIXIE, publicReason: () => ({ reason: "plan", hint: "pixie.ai public addresses need a paid plan, and only the developer can change it: raise a blocker asking them to upgrade" }) });
    h.git.write(WT, "compose.env.yaml", PIXIE_SPEC);
    expect((await up(h, true)).publicRoutes?.[0]).toEqual({ route: "hooks", address: null, reason: "plan", hint: "pixie.ai public addresses need a paid plan, and only the developer can change it: raise a blocker asking them to upgrade" });
  });

  it("leaves publicRoutes out for a project with no public route", async () => {
    const h = harness({ pixieDomainOf: PIXIE });
    expect((await up(h, true)).publicRoutes).toBeUndefined();
  });
});

describe("the executor keeps public names registered through an env's life (design §9.5)", () => {
  it("registers a public route's name at sync, marks it on sleep and wake, and removes it on destroy", async () => {
    const pub = new FakePublicExposer();
    const h = harness({ publicExposer: pub, pixieDomainOf: () => "example.dev" });
    h.git.write(WT, "compose.env.yaml", PIXIE_SPEC);
    const st = await h.controller.up("user:alice", { ...(await h.local.prepareUp({ worktree: WT })), public: { on: true } });
    await h.executor.drain();
    const token = (await h.store.getEnv(st.id))!.public_token;
    expect(pub.names.get(st.id)).toEqual([{ route: "hooks", hostname: `hooks-${token}.example.dev` }]);

    await h.controller.sleep(st.id);
    await h.executor.drain();
    expect(pub.sleeping.get(st.id)).toBe(true);
    await h.controller.up("user:alice", { ...(await h.local.prepareUp({ worktree: WT })), public: { on: true } });
    await h.executor.drain();
    expect(pub.sleeping.get(st.id)).toBe(false);

    await h.controller.down(st.id);
    await h.executor.drain();
    expect(pub.names.has(st.id)).toBe(false);
  });

  it("registers nothing while public access is off", async () => {
    const pub = new FakePublicExposer();
    const h = harness({ publicExposer: pub, pixieDomainOf: () => "example.dev" });
    h.git.write(WT, "compose.env.yaml", PIXIE_SPEC);
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect(pub.names.has(st.id)).toBe(false);
  });
});

describe("the provider's state in status (design §9.5)", () => {
  it("reports the provider's error beside each public route while its client isn't connected", async () => {
    const h = harness({ pixieDomainOf: () => "example.dev", publicState: () => ({ connected: false, error: "pixie.ai: the broker refused the link" }) });
    h.git.write(WT, "compose.env.yaml", PIXIE_SPEC);
    const st = await h.controller.up("user:alice", { ...(await h.local.prepareUp({ worktree: WT })), public: { on: true } });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).publicRoutes?.[0]).toMatchObject({ reason: "provider_error", hint: "pixie.ai: the broker refused the link" });
  });
});

describe("signing in after an env asked for public access (design §9.5)", () => {
  it("compiles the env again with its public names once the machine can have them", async () => {
    let signedIn = false;
    const h = harness({ pixieDomainOf: PIXIE, publicReason: () => (signedIn ? null : { reason: "not_signed_in", hint: "Only the developer can sign this machine in to pixie.ai: raise a blocker asking them to run pixie-env public login in a terminal, and don't run it yourself" }) });
    h.git.write(WT, "compose.env.yaml", PIXIE_SPEC);
    const before = await up(h, true);
    expect(before.publicRoutes?.[0]).toMatchObject({ address: null, reason: "not_signed_in" });
    expect(h.compiled(before.id).vars.ENV_PUBLIC_URL_hooks).toBe("");
    signedIn = true;
    await h.controller.publicChanged();
    await h.executor.drain();
    const after = await h.controller.status(before.id);
    expect(after.publicRoutes?.[0]?.address).toMatch(/^https:\/\/hooks-/);
    expect(h.compiled(after.id).vars.ENV_PUBLIC_URL_hooks).toBe(after.publicRoutes![0]!.address);
  });
});
