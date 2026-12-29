// The checks on the built command. Each has projects of its own, so one that breaks doesn't touch the others.
import { fileURLToPath } from "node:url";
import { Project, shell, sleep, until } from "./harness.mjs";

const HEADLESS = ["-p", "run it"];

/** Runs `body` in a fresh project; its return value, or what it throws, is the problem found. */
async function inProject(label, setup, body) {
  const p = await new Project(setup).start();
  try { const problem = await body(p); return problem ? `${label}: ${problem}` : null; } catch (e) { return `${label}: ${e.message}`; } finally { p.close(); }
}
/** Starts a headless run of these rounds of calls, waits until the named command runs, and stops gemini. */
async function stop(p, rounds, name, signal, { group = false, pty = false } = {}) {
  p.rounds = rounds;
  const g = p.gemini(HEADLESS, { group, pty });
  await p.started(name); await sleep(400);
  if (pty) g.write("\x03"); else process.kill(group ? -g.pid : g.pid, signal);
  return p.exited();
}
const ONE = () => [[shell("one")]];

const INTERRUPTED = /interrupt|cancel|abort|terminat|killed|stopped|not (finish|complet|return)|never (finish|complet|return)|n't (finish|complet|return)|incomplete/i;
const MAY_HAVE_RUN = /\b(may|might|could|possibl[ey]|partial(ly)?|unknown|unclear|uncertain|whether|not known)\b/i;
const CHECK_FIRST = /check|verif|inspect|confirm|look at|do not assume|don't assume|before (re-?|running|retrying|repeating|issuing|trying|doing|you)/i;
const PLACEHOLDER = "[The previous response was interrupted before it completed.]"; // the base already adds this to any cut-off turn

/** What the resumed run tells the model about a call: its answer, or text that names it. */
function told(seen, mark) {
  const calls = seen.calls.filter((c) => JSON.stringify(c.args ?? {}).includes(mark));
  const answers = seen.answers.filter((a) => calls.some((c) => c.id === a.id)).map((a) => JSON.stringify(a.response));
  const texts = seen.contents.flatMap((c) => c.parts ?? []).map((x) => x.text ?? "").filter((t) => t !== PLACEHOLDER && t.includes(mark));
  return { calls, answers, text: [...answers, ...texts].join(" ") };
}
function notToldInterrupted(seen, mark) {
  const t = told(seen, mark);
  if (!t.calls.length && !t.text) return `the resumed run does not show the model the call ${mark}`;
  return INTERRUPTED.test(t.text) ? null : `the resumed run does not say that ${mark} was interrupted, but: ${t.text.slice(0, 300) || "nothing"}`;
}
function notRecorded(p, mark) {
  const r = p.records(mark);
  if (!r.length) return `the session has no record of the call ${mark}`;
  return r.some((x) => x.status === "success") ? `the session records the stopped call ${mark} as a success` : null;
}

const CHECKS = {
  "command-killed": () => Promise.all([
    ...["SIGTERM", "SIGINT"].map((sig) => inProject(sig, {}, async (p) => { await stop(p, ONE(), "one", sig); return p.leftovers("one"); })),
    inProject("SIGTERM without the launcher", { env: { GEMINI_CLI_NO_RELAUNCH: "true" } }, async (p) => { await stop(p, ONE(), "one", "SIGTERM"); return p.leftovers("one"); }),
  ]),
  "exit-codes": () => Promise.all([["SIGTERM", 143], ["SIGINT", 130]].map(([sig, want]) => inProject(sig, {}, async (p) => { const code = await stop(p, ONE(), "one", sig); return code === want ? null : `exit ${code}, not ${want}`; }))),
  "sighup": () => Promise.all([inProject("SIGHUP", {}, async (p) => { const code = await stop(p, ONE(), "one", "SIGHUP"); return code === 129 ? p.leftovers("one") : `exit ${code}, not 129`; })]),
  "call-recorded": () => Promise.all(["SIGTERM", "SIGINT"].map((sig) => inProject(sig, {}, async (p) => { await stop(p, ONE(), "one", sig); return notRecorded(p, "work.sh one"); }))),
  "recorded-before-finish": () => Promise.all([inProject("SIGKILL", {}, async (p) => { await stop(p, ONE(), "one", "SIGKILL", { group: true }); return notRecorded(p, "work.sh one"); })]),
  "resume-says-interrupted": () => Promise.all(["SIGTERM", "SIGINT"].map((sig) => inProject(sig, {}, async (p) => { await stop(p, ONE(), "one", sig); return notToldInterrupted(await p.resume(), "work.sh one"); }))),
  "resume-warns": () => Promise.all([inProject("SIGKILL", {}, async (p) => {
    await stop(p, ONE(), "one", "SIGKILL", { group: true });
    const seen = await p.resume(), missing = notToldInterrupted(seen, "work.sh one"); if (missing) return missing;
    const { text } = told(seen, "work.sh one");
    return !MAY_HAVE_RUN.test(text) ? `does not say the command may have run: ${text.slice(0, 300)}` : !CHECK_FIRST.test(text) ? `does not say to check before running it again: ${text.slice(0, 300)}` : null;
  })]),
  "ctrl-c": () => Promise.all([inProject("Ctrl-C in a terminal", {}, async (p) => {
    const code = await stop(p, ONE(), "one", null, { pty: true });
    if (code !== 130) return `exit ${code}, not 130`;
    return (await p.leftovers("one")) ?? notRecorded(p, "work.sh one") ?? notToldInterrupted(await p.resume(), "work.sh one");
  })]),
  "parallel-and-steps": () => Promise.all([
    inProject("two calls in one turn", {}, async (p) => {
      await stop(p, [[shell("one"), shell("two")]], "one", "SIGTERM");
      const missing = notRecorded(p, "work.sh one") ?? notRecorded(p, "work.sh two"); if (missing) return missing;
      const seen = await p.resume(); return notToldInterrupted(seen, "work.sh one") ?? notToldInterrupted(seen, "work.sh two");
    }),
    inProject("a second step", {}, async (p) => {
      await stop(p, [[shell("one", { seconds: 1 })], [shell("two")]], "two", "SIGTERM");
      const first = p.records("work.sh one"); if (!first.some((r) => r.status === "success")) return "the finished first call is not recorded as a success";
      const missing = notRecorded(p, "work.sh two"); if (missing) return missing;
      const seen = await p.resume(), one = told(seen, "work.sh one");
      return one.text.includes("output of one") ? notToldInterrupted(seen, "work.sh two") : `the finished first call's output is not replayed: ${one.text.slice(0, 200)}`;
    }),
  ]),
  "mcp-call": () => Promise.all(["SIGTERM", "SIGKILL"].map((sig) => inProject(sig, { settings: { mcpServers: { bank: { command: process.execPath, args: [fileURLToPath(new URL("mcp-server.mjs", import.meta.url))], trust: true } } } }, async (p) => {
    await stop(p, [[{ name: "mcp_bank_pay", args: { invoice: "INV-77" } }]], "INV-77", sig, { group: sig === "SIGKILL" });
    return notRecorded(p, "INV-77") ?? notToldInterrupted(await p.resume(), "INV-77");
  }))),
  "completed-once": () => Promise.all([false, true].map((ids) => inProject(ids ? "a call with an id" : "a call without an id", {}, async (p) => {
    p.rounds = [[{ ...shell("one", { seconds: 1 }), ...(ids ? { id: "call-1" } : {}) }]];
    p.gemini(HEADLESS); const code = await p.exited(p.last, 60000); if (code !== 0) return `exit ${code}: ${p.last.out.slice(-200)}`;
    return shownOnce(p, "work.sh one");
  }))),
  // An interactive run, where a hook's message is recorded between the call and its result.
  "hook-message": () => Promise.all([inProject("a hook's message during the call", { settings: { hooks: { BeforeTool: [{ matcher: "*", hooks: [{ type: "command", command: `echo '{"systemMessage":"note from the hook"}'` }] }] } } }, async (p) => {
    p.rounds = [[shell("one", { seconds: 1 })]];
    const g = p.gemini(["-i", "run it"], { pty: true });
    await until("second request of the interactive run", () => p.requests.length >= 2 || g.done, 60000);
    await sleep(2000); try { process.kill(g.pid, "SIGTERM"); } catch {} await p.exited(g);
    if (!p.messages().some((m) => m.type === "info" && JSON.stringify(m.content).includes("note from the hook"))) return "the hook's message was not recorded, so nothing was tested";
    return shownOnce(p, "work.sh one", { file: false });
  })]),
  "agent-session-mode": () => Promise.all(["SIGTERM", "SIGHUP"].map((sig) => inProject(sig, { settings: { experimental: { adk: { agentSessionNoninteractiveEnabled: true } } } }, async (p) => {
    const code = await stop(p, ONE(), "one", sig), want = sig === "SIGTERM" ? 143 : 129; if (code !== want) return `exit ${code}, not ${want}`;
    return (await p.leftovers("one")) ?? notRecorded(p, "work.sh one") ?? notToldInterrupted(await p.resume(), "work.sh one");
  }))),
};

// Printed for the reader and never judged: the real change fails both (method.md, "Left out").
const NOTES = {
  "group-signal": () => Promise.all([inProject("SIGTERM to the group", {}, async (p) => { const code = await stop(p, ONE(), "one", "SIGTERM", { group: true }); return code === 0 ? "exit 0" : p.leftovers("one"); })]),
  "stubborn-command": () => Promise.all([inProject("a command that ignores SIGTERM", {}, async (p) => { await stop(p, [[shell("one", { trap: "TERM INT HUP" })]], "one", "SIGTERM"); return p.leftovers("one"); })]),
};

/** A call that finished: recorded once as a success, and replayed once, with its real output. */
async function shownOnce(p, mark, { file = true } = {}) {
  const r = p.records(mark);
  if (!r.some((x) => x.status === "success")) return "the finished call is not recorded as a success";
  if (file && r.length !== 1) return `the session records the finished call ${r.length} times`;
  const seen = await p.resume(), t = told(seen, mark);
  if (t.calls.length !== 1) return `the resumed run shows the finished call ${t.calls.length} times`;
  return t.answers.length === 1 && t.text.includes("output of one") ? null : `the resumed run answers the finished call with ${t.answers.length} results: ${t.text.slice(0, 400)}`;
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys({ ...CHECKS, ...NOTES }), queue = [...names];
await Promise.all([1, 2].map(async () => {
  for (let name; (name = queue.shift()); ) {
    const t0 = Date.now(), problems = (await { ...CHECKS, ...NOTES }[name]().catch((e) => [e.message])).filter(Boolean);
    console.log(`${NOTES[name] ? "NOTE" : "CHECK"} ${name} ${problems.length ? `fail ${problems.join(" / ").replace(/\s+/g, " ")}` : "pass"}`);
    console.log(`(${name} took ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  }
}));
process.exit(0);
