// Drives one headless Claude Code session in the agent box over stream-json, and decides when it
// has stopped working: the last turn has ended (a result after the last assistant event), Claude
// Code's own background-task list is empty (no background subagent, shell or monitor), the caller's
// hold check is clear, no process the agent started is still running in the box, and nothing has
// arrived for a quiet spell. A background task, a process or a hold that outlasts its grace no longer
// counts. Then the caller's decide(lastMessage) says where it stands: "done" or "blocked" ends the run,
// anything else (a question, a proposal, a stop part-way) gets the reply "your recommendation" and the
// loop goes on. build-bench decides with a Sonnet judge; hello-bench decides by reading the last message
// itself.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { strayProcesses } from "./sandbox.mjs";

export const REPLY = "your recommendation";
const STEP_ASKS = 3;

/**
 * Runs the session to an end: task first, then each of next once the one before it stops without a question. Resolves with
 * { status: done|blocked|stalled|timeout|crashed|judge-failed|usage-limit, verdicts, replies, lastMessage, strays, sessionId }.
 */
export function runSession({ agent, task, next = [], model, effort, authEnv, streamPath, decide, limits, log, claudeArgs = [], env = {}, holding = () => false, ignoreProcs = null, spawnHere = null, strays: listStrays = null, settingsPath = "/opt/bench/settings.json" }) {
  return new Promise((resolve) => {
    const args = ["exec", "-i", "-u", "agent", "-w", "/work/repo",
      ...Object.entries({ ...env, ...authEnv }).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      agent, "claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--model", model, "--effort", effort, "--dangerously-skip-permissions", "--settings", settingsPath, ...claudeArgs];
    // spawnHere: run Claude Code directly (the caller is already inside the box), with spawnHere as its working folder.
    const child = spawnHere
      ? spawn("claude", args.slice(args.indexOf(agent) + 2), { cwd: spawnHere, env: { ...process.env, ...env, ...authEnv }, stdio: ["pipe", "pipe", "pipe"] })
      : spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const stream = createWriteStream(streamPath);
    const started = Date.now();
    const st = {
      busy: true, bg: [], lastEventAt: Date.now(), idleSince: null, judging: false,
      turnText: [], lastMessage: "", replies: 0, stepAsks: 0, verdicts: [], sessionId: null, strays: [], ended: false,
    };

    const send = (text) => {
      const msg = { type: "user", message: { role: "user", content: text } };
      stream.write(JSON.stringify({ runner: "sent", text }) + "\n");
      child.stdin.write(JSON.stringify(msg) + "\n");
      st.busy = true; st.turnText = []; st.lastEventAt = Date.now(); st.idleSince = null;
    };

    const finish = (status) => {
      if (st.ended) return;
      st.ended = true;
      clearInterval(tick);
      try { child.stdin.end(); } catch {}
      const kill = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.once("exit", () => clearTimeout(kill));
      stream.end();
      resolve({ status, verdicts: st.verdicts, replies: st.replies, lastMessage: st.lastMessage, strays: st.strays, sessionId: st.sessionId, minutes: (Date.now() - started) / 60000 });
    };

    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while (!st.ended && (i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        stream.write(line + "\n");
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        st.lastEventAt = Date.now(); st.idleSince = null;
        st.sessionId ??= ev.session_id ?? null;
        if (ev.type === "assistant") {
          st.busy = true;
          // The last message is the text after the turn's last tool call (the narration before it is not).
          for (const b of ev.message?.content ?? []) {
            if (b.type === "tool_use" && !ev.parent_tool_use_id) st.turnText = [];
            else if (b.type === "text" && b.text.trim() && !ev.parent_tool_use_id) st.turnText.push(b.text);
          }
        } else if (ev.type === "user" && !ev.parent_tool_use_id) {
          // a tool result or an injected notification: still the same turn
        } else if (ev.type === "control_request" && ev.request?.subtype === "can_use_tool") {
          // With --permission-prompt-tool stdio, a tool the hooks didn't settle asks here: allow it as asked.
          child.stdin.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: ev.request_id,
            response: { behavior: "allow", updatedInput: ev.request.input ?? {} } } }) + "\n");
        } else if (ev.type === "system" && ev.subtype === "background_tasks_changed") {
          st.bg = ev.tasks ?? [];
        } else if (ev.type === "result") {
          st.busy = false;
          if (st.turnText.length) st.lastMessage = st.turnText.join("\n\n");
          else if (typeof ev.result === "string" && ev.result.trim()) st.lastMessage = ev.result;
          // The account's usage limit ends the session with this message: no judge or reply can move it on.
          if (!st.ended && /hit your .*limit/i.test(String(ev.result))) { log("usage limit reached"); finish("usage-limit"); }
        }
      }
    });
    child.stderr.on("data", (d) => stream.write(JSON.stringify({ runner: "stderr", text: String(d) }) + "\n"));
    child.on("exit", (code) => {
      if (!st.ended) { log(`claude exited (${code}) without a verdict`); finish("crashed"); }
    });

    const tick = setInterval(async () => {
      if (st.ended || st.judging) return;
      if (Date.now() - started > limits.timeoutMin * 60000) { log("wall-clock limit reached"); return finish("timeout"); }
      if (st.busy) return;
      if (Date.now() - st.lastEventAt < limits.quietSec * 1000) return;
      // Stopped by the stream's account; anything the agent left running (its own background tasks, or other
      // processes in the box) still counts as work, up to a grace period: a dev server it started in the
      // background and never stopped must not hold the run until the wall-clock limit.
      const strays = listStrays ? listStrays() : strayProcesses(agent, ignoreProcs);
      st.idleSince ??= Date.now();
      // A background task gets longer than a stray process: it may be a test suite the agent is waiting on.
      // The caller's hold gets the longest: ob's lanes wait on whole builds. But its note may never be cleared.
      const held = holding();
      const grace = held ? limits.holdGraceMin ?? 90 : st.bg.length ? Math.max(limits.strayGraceMin, limits.bgGraceMin ?? 30) : limits.strayGraceMin;
      if ((strays.length || st.bg.length || held) && Date.now() - st.idleSince < grace * 60000) return;
      st.strays = strays;
      if (st.bg.length) log(`judging with ${st.bg.length} background task(s) still running: ${st.bg.map((t) => t.description ?? t.task_id).join(" | ").slice(0, 200)}`);
      if (held) log("judging although the caller still holds the session");
      if (strays.length) log(`judging with ${strays.length} process(es) still running: ${strays.map((p) => p.args).join(" | ").slice(0, 200)}`);

      st.judging = true;
      let v;
      try { v = await decide(st.lastMessage); } catch (e) {
        st.judging = false;
        st.judgeFailures = (st.judgeFailures ?? 0) + 1;
        log(`decision failed (${st.judgeFailures}): ${e.message.slice(0, 200)}`);
        if (st.judgeFailures >= 3) finish("judge-failed");
        return; // try again on a later tick
      }
      st.judging = false;
      if (st.ended) return;
      if (st.busy || Date.now() - st.lastEventAt < limits.quietSec * 1000) return; // it woke up meanwhile
      st.verdicts.push({ at: new Date().toISOString(), ...v });
      stream.write(JSON.stringify({ runner: "verdict", ...v }) + "\n");
      log(`verdict: ${v.verdict} (${v.reason.slice(0, 140)})`);
      // A mode that builds in steps gets its next step once the last one stops without a question: before the last
      // step, the issue is not meant to be built yet. A step that still ends on a question after STEP_ASKS answers
      // moves on too, so a question the reply can't settle doesn't keep the later steps from running.
      if (next.length && (v.verdict !== "asking" || ++st.stepAsks >= STEP_ASKS)) {
        log(v.verdict === "asking" ? `next step after ${STEP_ASKS} questions` : "next step");
        st.stepAsks = 0;
        return send(next.shift());
      }
      if (v.verdict === "done" || v.verdict === "blocked") return finish(v.verdict);
      if (st.replies >= limits.maxReplies) { log("reply limit reached"); return finish("stalled"); }
      st.replies++;
      send(v.reply ?? REPLY);
    }, 5_000);

    send(task);
  });
}
