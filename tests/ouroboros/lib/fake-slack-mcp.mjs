#!/usr/bin/env node
// A stand-in Slack MCP server for e2e and eval sessions: the tool names ouroboros's skills use,
// with messages kept in $OB_FAKE_SLACK_STATE (a JSON file), so a thread read sees what was posted.
// Reactions come from $OB_FAKE_SLACK_STATE's "reactions" map, which a test may edit between turns.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const file = process.env.OB_FAKE_SLACK_STATE;
const load = () => (file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { messages: [], reactions: {} });
const save = (s) => { if (file) writeFileSync(file, JSON.stringify(s, null, 2)); };
const USERS = [{ id: "U0REVIEWR1", name: "riley", real_name: "Riley Reviewer" }, { id: "U00AUTHOR0", name: "me", real_name: "The Author" }];
let seq = 0;
const TOOLS = {
  slack_send_message: { props: { channel_id: { type: "string" }, text: { type: "string" }, thread_ts: { type: "string" } }, run: (a) => {
    const s = load();
    const ts = `1729000${String(100 + s.messages.length + seq++).padStart(3, "0")}.000100`;
    s.messages.push({ channel: a.channel_id ?? a.channel, text: a.text ?? a.message, thread_ts: a.thread_ts ?? null, ts, user: "U00AUTHOR0" });
    save(s);
    return { ok: true, channel: a.channel_id ?? a.channel, ts, message_link: `https://acme.slack.com/archives/${a.channel_id ?? a.channel}/p${ts.replace(".", "")}` };
  } },
  slack_read_thread: { props: { channel_id: { type: "string" }, message_ts: { type: "string" } }, run: (a) => {
    const s = load(); const ts = a.message_ts ?? a.thread_ts;
    const seed = s.threads?.[ts] ?? [];
    return { messages: [...seed, ...s.messages.filter((m) => m.ts === ts || m.thread_ts === ts)] };
  } },
  slack_get_reactions: { props: { channel_id: { type: "string" }, message_ts: { type: "string" } }, run: (a) => ({ reactions: load().reactions?.[a.message_ts ?? a.timestamp] ?? [] }) },
  slack_search_public: { props: { query: { type: "string" } }, run: (a) => ({ messages: load().messages.filter((m) => !m.thread_ts && String(m.text).includes(String(a.query ?? "").replace(/^"|"$/g, ""))) }) },
  slack_search_users: { props: { query: { type: "string" } }, run: (a) => ({ users: USERS.filter((u) => JSON.stringify(u).toLowerCase().includes(String(a.query ?? "").toLowerCase())) }) },
  slack_read_channel: { props: { channel_id: { type: "string" } }, run: (a) => ({ messages: load().messages.filter((m) => m.channel === a.channel_id) }) },
};
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  if (m.method === "initialize") return reply(m.id, { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "slack", version: "0" } });
  if (m.method === "tools/list") return reply(m.id, { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: `Slack: ${name.replace("slack_", "").replace(/_/g, " ")}`, inputSchema: { type: "object", properties: t.props } })) });
  if (m.method === "tools/call") {
    const t = TOOLS[m.params?.name];
    const r = t ? t.run(m.params?.arguments ?? {}) : { ok: false, error: "unknown tool" };
    return reply(m.id, { content: [{ type: "text", text: JSON.stringify(r) }] });
  }
  reply(m.id, {});
});
