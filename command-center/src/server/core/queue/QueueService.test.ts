import { Context, Effect, Fiber, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { QueueService } from "./QueueService.ts";

const ask = (pid: number, label = `job ${pid}`) => ({
  pid,
  label,
  repo: "/work/app",
  session: null,
});

const run = <A>(
  body: Effect.Effect<A, never, QueueService>,
  alive: (pid: number) => boolean = () => true,
) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(
        Layer.effect(
          QueueService,
          QueueService.make({
            alive: (pid) => Effect.succeed(alive(pid)),
            sweepEvery: "20 millis",
          }),
        ),
      ),
    ),
  );

describe("QueueService", () => {
  it("grants requests in the order they arrived, one at a time", () =>
    run(
      Effect.gen(function* () {
        const queue = yield* QueueService;
        const a = yield* queue.request(ask(1));
        const b = yield* queue.request(ask(2));
        const c = yield* queue.request(ask(3));
        expect(a.state).toBe("granted");
        expect(b).toMatchObject({ state: "waiting", ahead: 1, holder: { label: "job 1" } });
        expect(c).toMatchObject({ state: "waiting", ahead: 2 });

        yield* queue.release(a.id);
        expect((yield* queue.wait(b.id, 0)).state).toBe("granted");
        expect(yield* queue.wait(c.id, 0)).toMatchObject({ state: "waiting", ahead: 1 });
      }),
    ));

  it("answers a waiting request's long poll as soon as the holder releases", () =>
    run(
      Effect.gen(function* () {
        const queue = yield* QueueService;
        const a = yield* queue.request(ask(1));
        const b = yield* queue.request(ask(2));
        const polled = yield* Effect.fork(queue.wait(b.id, 25));
        yield* Effect.sleep("50 millis");
        const released = Date.now();
        yield* queue.release(a.id);
        const answer = yield* Fiber.join(polled);
        expect(answer.state).toBe("granted");
        expect(Date.now() - released).toBeLessThan(1000);
      }),
    ));

  it("answers a long poll with the request still waiting when the wait passes", () =>
    run(
      Effect.gen(function* () {
        const queue = yield* QueueService;
        yield* queue.request(ask(1));
        const b = yield* queue.request(ask(2));
        expect((yield* queue.wait(b.id, 0.05)).state).toBe("waiting");
      }),
    ));

  it("frees the resource when its holder's process has exited", () => {
    const dead = new Set<number>();
    return run(
      Effect.gen(function* () {
        const queue = yield* QueueService;
        yield* queue.request(ask(1));
        const b = yield* queue.request(ask(2));
        dead.add(1);
        const answer = yield* queue.wait(b.id, 1);
        expect(answer.state).toBe("granted");
        expect((yield* queue.view()).holder?.label).toBe("job 2");
      }),
      (pid) => !dead.has(pid),
    );
  });

  it("drops a waiter that leaves the line, so the ones behind it move up", () =>
    run(
      Effect.gen(function* () {
        const queue = yield* QueueService;
        yield* queue.request(ask(1));
        const b = yield* queue.request(ask(2));
        const c = yield* queue.request(ask(3));
        yield* queue.release(b.id);
        expect(yield* queue.wait(c.id, 0)).toMatchObject({ state: "waiting", ahead: 1 });
        expect((yield* queue.wait(b.id, 0)).state).toBe("gone");
      }),
    ));

  it("keeps sweeping after the scope that built it closes, as the server's does once it has started", async () => {
    const dead = new Set<number>();
    const queue = await Effect.runPromise(
      Effect.scoped(
        Layer.build(
          Layer.effect(
            QueueService,
            QueueService.make({
              alive: (pid) => Effect.succeed(!dead.has(pid)),
              sweepEvery: "20 millis",
            }),
          ),
        ),
      ).pipe(Effect.map((context) => Context.get(context, QueueService))),
    );
    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        yield* queue.request(ask(1));
        const b = yield* queue.request(ask(2));
        dead.add(1);
        return yield* queue.wait(b.id, 1);
      }),
    );
    expect(answer.state).toBe("granted");
  });
});
