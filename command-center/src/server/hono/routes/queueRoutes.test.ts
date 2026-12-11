import { Effect, Layer } from "effect";
import { testClient } from "hono/testing";
import { describe, expect, it } from "vitest";
import { QueueService } from "../../core/queue/QueueService.ts";
import { queueRoutes } from "./queueRoutes.ts";

const client = async () =>
  testClient(
    await Effect.runPromise(
      queueRoutes.pipe(
        Effect.provide(
          Layer.effect(
            QueueService,
            QueueService.make({ alive: () => Effect.succeed(true), sweepEvery: "1 second" }),
          ),
        ),
      ),
    ),
  );

const ask = (pid: number, label: string) => ({ json: { pid, label, repo: "/work/app" } });

describe("/api/queue", () => {
  it("answers a request at once: granted, or waiting behind the holder", async () => {
    const queue = await client();
    const a = await (await queue.requests.$post(ask(11, "build A"))).json();
    const b = await (await queue.requests.$post(ask(12, "build B"))).json();
    expect(a).toMatchObject({ state: "granted" });
    expect(b).toMatchObject({ state: "waiting", ahead: 1, holder: { label: "build A", pid: 11 } });
  });

  it("grants the next request when the holder deletes its own", async () => {
    const queue = await client();
    const a = await (await queue.requests.$post(ask(11, "build A"))).json();
    const b = await (await queue.requests.$post(ask(12, "build B"))).json();
    expect((await queue.requests[":id"].$delete({ param: { id: a.id } })).status).toBe(200);
    const answer = await (
      await queue.requests[":id"].$get({ param: { id: b.id }, query: { wait: "0" } })
    ).json();
    expect(answer).toMatchObject({ state: "granted" });
  });

  it("lists the holder and the waiters in order", async () => {
    const queue = await client();
    await queue.requests.$post(ask(11, "build A"));
    await queue.requests.$post(ask(12, "build B"));
    const view = await (await queue.index.$get()).json();
    expect(view.holder?.label).toBe("build A");
    expect(view.waiting.map((w) => w.label)).toEqual(["build B"]);
  });

  it("refuses a request without a pid", async () => {
    const queue = await client();
    const res = await queue.requests.$post({ json: { pid: 0, label: "x", repo: "/r" } });
    expect(res.status).toBe(400);
  });
});
