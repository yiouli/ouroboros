import { describe, expect, it } from "vitest";
import { Mirror } from "./Mirror.ts";
import { OWNER, threadWorld } from "./testWorld.ts";
import { entriesAfter, type MirrorEntry } from "./transcriptEntries.ts";

const S1 = "11111111-1111-4111-8111-111111111111";

const setup = () => {
  const world = threadWorld();
  const transcript: MirrorEntry[] = [];
  const mirror = new Mirror({
    ...world,
    entriesAfter: (_id, uuid) => entriesAfter(transcript, uuid),
    originOf: () => "terminal",
  });
  world.threads.insert({
    session_id: S1,
    person: OWNER.id,
    channel: "DU",
    root: "1.0",
    project_dir: "/w/app",
    mirrored_entry: null,
    pending_start: false,
    status_message: null,
  });
  return { ...world, mirror, transcript };
};

describe("Mirror", () => {
  it("posts a reply appended to the transcript in one sync, and never twice", async () => {
    const { mirror, messenger, transcript } = setup();
    transcript.push({ uuid: "a", kind: "reply", text: "Done: the login works." });
    await mirror.sessionChanged(S1);
    expect(messenger.posts.map((p) => p.message)).toEqual([
      { kind: "reply", text: "Done: the login works." },
    ]);
    await mirror.sessionChanged(S1);
    expect(messenger.posts).toHaveLength(1);
  });

  it("marks text typed elsewhere, cut to 500 characters, and skips the echo of a message from this thread", async () => {
    const { mirror, messenger, transcript, threads } = setup();
    threads.recordDelivery(S1, "sent from Slack", Date.now());
    transcript.push(
      { uuid: "a", kind: "user", text: "sent from Slack" },
      { uuid: "b", kind: "user", text: "x".repeat(600) },
      { uuid: "c", kind: "other" },
      { uuid: "d", kind: "reply", text: "ok" },
    );
    await mirror.sessionChanged(S1);
    expect(messenger.posts.map((p) => p.message.kind)).toEqual(["elsewhere", "reply"]);
    const elsewhere = messenger.posts[0]?.message;
    expect(elsewhere?.kind === "elsewhere" && elsewhere.text.length).toBe(500);
    expect(elsewhere?.kind === "elsewhere" && elsewhere.from).toBe("terminal");
    expect(threads.get(S1, OWNER.id)?.mirrored_entry).toBe("d");
  });

  it("posts a supervisor delivery's echo as the supervisor's message, never as the owner's, even after the turn it waited behind", async () => {
    const { mirror, messenger, transcript, threads } = setup();
    const text = "From the command center's supervisor, not the owner, at 14:05: how are things?";
    threads.recordDelivery(S1, text, Date.now() - 60 * 60_000, "supervisor");
    threads.recordDelivery(S1, "sent from Slack", Date.now());
    transcript.push(
      { uuid: "a", kind: "user", text: "sent from Slack" },
      { uuid: "b", kind: "user", text },
      { uuid: "c", kind: "reply", text: "Building; nothing blocks me." },
    );
    await mirror.sessionChanged(S1);
    expect(messenger.posts.map((p) => p.message)).toEqual([
      { kind: "elsewhere", text, from: "supervisor" },
      { kind: "reply", text: "Building; nothing blocks me." },
    ]);
  });

  it("posts a supervisor delivery written mid-turn (a queued message) as the supervisor's, and any other queued message not at all, as before", async () => {
    const { mirror, messenger, transcript, threads } = setup();
    const text = "From the command center's supervisor, not the owner, at 22:26: how are things?";
    threads.recordDelivery(S1, text, Date.now() - 60 * 60_000, "supervisor");
    transcript.push(
      { uuid: "a", kind: "queued", text: "typed in the terminal mid-turn" },
      { uuid: "b", kind: "queued", text },
      { uuid: "c", kind: "reply", text: "Reading the decision files." },
    );
    await mirror.sessionChanged(S1);
    expect(messenger.posts.map((p) => p.message)).toEqual([
      { kind: "elsewhere", text, from: "supervisor" },
      { kind: "reply", text: "Reading the decision files." },
    ]);
  });

  it("posts a supervisor message sent between sessions as the supervisor's, and another session's message not at all (SV-R66)", async () => {
    const { mirror, messenger, transcript, threads } = setup();
    const text = "From the command center's supervisor, not the owner, at 14:05: how are things?";
    threads.recordDelivery(S1, text, Date.now() - 60 * 60_000, "supervisor");
    transcript.push(
      { uuid: "a", kind: "peer", text: "a sub-agent's report" },
      { uuid: "b", kind: "peer", text },
      { uuid: "c", kind: "reply", text: "Building; nothing blocks me." },
    );
    await mirror.sessionChanged(S1);
    expect(messenger.posts.map((p) => p.message)).toEqual([
      { kind: "elsewhere", text, from: "supervisor" },
      { kind: "reply", text: "Building; nothing blocks me." },
    ]);
  });

  it("posts every message of a live burst, however many (GH-413)", async () => {
    const world = threadWorld();
    const transcript: MirrorEntry[] = Array.from({ length: 30 }, (_, i) => ({
      uuid: `e${i}`,
      kind: "reply" as const,
      text: `reply ${i}`,
    }));
    const mirror = new Mirror({
      ...world,
      entriesAfter: (_id, uuid) => entriesAfter(transcript, uuid),
      originOf: () => "terminal",
    });
    world.threads.insert({
      session_id: S1,
      person: OWNER.id,
      channel: "DU",
      root: "1.0",
      project_dir: "/w/app",
      mirrored_entry: null,
      pending_start: false,
      status_message: null,
    });
    await mirror.sessionChanged(S1);
    expect(world.messenger.posts).toHaveLength(30);
  });
});
