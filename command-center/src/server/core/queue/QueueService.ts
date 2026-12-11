import { FileSystem } from "@effect/platform";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schedule,
  Stream,
  SubscriptionRef,
} from "effect";
import type { InferEffect } from "../../lib/effect/types.ts";
import {
  answerFor,
  type QueueAnswer,
  type QueueRequest,
  viewOf,
  withoutDead,
  zombie,
} from "./queueState.ts";

export type QueueAsk = Omit<QueueRequest, "id" | "at">;

/** Whether a signal reaches the process; one owned by another user (EPERM) still counts. */
const signalable = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
};

/**
 * Whether a process on this machine still runs. A zombie, one that exited but that no parent has reaped, takes
 * signals yet runs nothing, so where /proc tells (Linux) it counts as exited: in a container whose first process
 * never reaps, a holder killed there would otherwise hold the queue for good.
 */
const pidAlive = (fs: FileSystem.FileSystem) => (pid: number) =>
  fs.readFileString(`/proc/${pid}/stat`).pipe(
    Effect.map((stat) => !zombie(stat)),
    Effect.orElse(() => Effect.sync(() => signalable(pid))),
  );

/**
 * The machine's shared-resource queue. Agents request the resource here, wait on a long poll until it is
 * theirs, and release it when their work ends. A sweep drops each request whose process has exited, so a
 * holder that dies frees the resource for the next one in line.
 */
const make = (deps: {
  alive: (pid: number) => Effect.Effect<boolean>;
  sweepEvery: Duration.DurationInput;
}) =>
  Effect.gen(function* () {
    const ref = yield* SubscriptionRef.make<QueueRequest[]>([]);

    const sweep = Effect.gen(function* () {
      const queue = yield* SubscriptionRef.get(ref);
      const live = yield* Effect.filter(queue, (r) => deps.alive(r.pid));
      const livePids = new Set(live.map((r) => r.pid));
      yield* SubscriptionRef.updateSome(ref, (now) => {
        // A request that arrived during the check is kept: its pid was not looked at.
        const left = withoutDead(
          now,
          (pid) => livePids.has(pid) || !queue.some((r) => r.pid === pid),
        );
        return left.length === now.length ? Option.none() : Option.some(left);
      });
    });
    // A daemon: the server builds its layers in a scope that closes once it has started.
    yield* Effect.forkDaemon(sweep.pipe(Effect.repeat(Schedule.spaced(deps.sweepEvery))));

    const current = (id: string): Effect.Effect<QueueAnswer> =>
      SubscriptionRef.get(ref).pipe(Effect.map((queue) => answerFor(queue, id)));

    const request = (ask: QueueAsk): Effect.Effect<QueueAnswer> => {
      const id = crypto.randomUUID();
      return SubscriptionRef.update(ref, (queue) => [
        ...queue,
        { ...ask, id, at: new Date().toISOString() },
      ]).pipe(Effect.zipRight(current(id)));
    };

    /** Answers once the request is granted or gone, or after `seconds` with it still waiting. */
    const wait = (id: string, seconds: number): Effect.Effect<QueueAnswer> =>
      ref.changes.pipe(
        Stream.filter((queue) => answerFor(queue, id).state !== "waiting"),
        Stream.runHead,
        Effect.timeout(Duration.seconds(seconds)),
        Effect.ignore,
        Effect.zipRight(current(id)),
      );

    const release = (id: string): Effect.Effect<void> =>
      SubscriptionRef.update(ref, (queue) => queue.filter((r) => r.id !== id));

    const view = () => SubscriptionRef.get(ref).pipe(Effect.map(viewOf));

    return { request, wait, release, view };
  });

export type IQueueService = InferEffect<ReturnType<typeof make>>;

export class QueueService extends Context.Tag("QueueService")<QueueService, IQueueService>() {
  static make = make;
  static Live = Layer.effect(
    this,
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      make({ alive: pidAlive(fs), sweepEvery: "2 seconds" }),
    ),
  );
}
