// The `slack` driver of this repository's extension: it posts in the test Slack workspace and reads
// what was posted there, through Slack's Web API with a bot token of that workspace.
//
// It works only in the test workspace. Before any other call it asks Slack which workspace the token
// belongs to (auth.test), and refuses unless that is the workspace the profile's
// proof.live.slack_workspace names, so a case never posts anywhere else. The token comes from a file
// only its owner may read, and never reaches an answer, an error or the run's evidence.
import { readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

const API = () => (process.env.PIXIE_VERIFY_SLACK_API ?? "https://slack.com/api").replace(/\/$/, "");
const tokenFile = () => process.env.PIXIE_VERIFY_SLACK_TOKEN_FILE ?? join(userInfo().homedir, ".config/ouroboros/slack-test-token");

/** The leaf values of a YAML file written in block style, by their dotted paths; enough for the profile's scalars. */
export function yamlScalars(text) {
  const out = {};
  const stack = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "");
    const m = /^(\s*)([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (!m || /^\s*#/.test(raw)) continue;
    const indent = m[1].length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const path = [...stack.map((s) => s.key), m[2]].join(".");
    if (m[3] === "") stack.push({ indent, key: m[2] });
    else out[path] = m[3].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** The test workspace's team id, from the repository's shared profile. */
function workspace() {
  let text = "";
  try { text = readFileSync(".ouroboros/profile.yaml", "utf8"); } catch { /* no profile */ }
  const id = yamlScalars(text)["proof.live.slack_workspace"];
  if (!id) throw new Error("the profile names no test workspace: set proof.live.slack_workspace to its team id with ob profile set proof.live.slack_workspace <id>");
  return id;
}

/** The bot token, from a file only its owner may read. */
function token() {
  const file = tokenFile();
  let st;
  try { st = statSync(file); } catch { throw new Error(`no Slack bot token of the test workspace at ${file}: save one there, mode 0600`); }
  if (st.mode & 0o077) throw new Error(`${file} must be mode 0600, since it holds a credential`);
  const t = readFileSync(file, "utf8").split("\n")[0].trim();
  if (!t) throw new Error(`${file} is empty`);
  return t;
}

/** One Web API call, its arguments form-encoded and the token in the header. */
async function slack(tok, method, args = {}) {
  const body = new URLSearchParams(Object.entries(args).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
  const res = await fetch(`${API()}/${method}`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/x-www-form-urlencoded" }, body });
  const doc = await res.json().catch(() => ({ ok: false, error: `an answer that is not JSON (HTTP ${res.status})` }));
  if (!doc.ok) throw new Error(`Slack's ${method} answered ${doc.error ?? `HTTP ${res.status}`}`);
  return doc;
}

/** The token, once Slack says it belongs to the test workspace. */
async function session() {
  const want = workspace();
  const tok = token();
  const who = await slack(tok, "auth.test");
  if (who.team_id !== want) throw new Error(`the token in ${tokenFile()} belongs to the workspace ${who.team_id}, and the test workspace is ${want}: this driver posts only in the test workspace`);
  return tok;
}

const need = (call, field) => {
  const v = call?.[field];
  if (typeof v !== "string" || !v.trim()) throw new Error(`the slack call needs ${field}, a string`);
  return v;
};

/** act: `{ post, channel, thread? }`. */
export async function post(req) {
  const c = req.call ?? {};
  if (c.post === undefined) throw new Error("the slack driver's one action is post");
  const text = need(c, "post");
  const channel = need(c, "channel");
  const tok = await session();
  const r = await slack(tok, "chat.postMessage", { channel, text, thread_ts: c.thread });
  return { ok: true, seen: `posted ${r.ts} in ${r.channel}${c.thread ? `, in the thread ${c.thread}` : ""}`, value: { channel: r.channel, ts: r.ts } };
}

/** A matcher of a message's text: a substring, or `/a regular expression/` with its flags. */
function matcher(want) {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(want);
  if (!m) return (t) => t.includes(want);
  const re = new RegExp(m[1], m[2]);
  return (t) => re.test(t);
}

/** observe: `{ message, channel, thread?, from? }`, among the messages posted since the step began. */
export async function observe(req) {
  const c = req.call ?? {};
  if (c.message === undefined) throw new Error("the slack driver's one observation is message");
  const want = need(c, "message");
  const channel = need(c, "channel");
  const tok = await session();
  const oldest = req.since ? String(Date.parse(req.since) / 1000) : undefined;
  const r = c.thread
    ? await slack(tok, "conversations.replies", { channel, ts: c.thread, oldest, limit: 200 })
    : await slack(tok, "conversations.history", { channel, oldest, limit: 200 });
  const match = matcher(want);
  const all = (r.messages ?? []).filter((m) => !oldest || Number(m.ts) >= Number(oldest));
  const hit = all.find((m) => match(String(m.text ?? "")) && (!c.from || m.user === c.from || m.bot_id === c.from));
  const where = `${channel}${c.thread ? `, thread ${c.thread}` : ""}`;
  if (hit) return { ok: true, seen: `${hit.ts} in ${where}: ${String(hit.text).slice(0, 200)}`, value: { channel, ts: hit.ts, text: hit.text, user: hit.user ?? hit.bot_id ?? null } };
  return { ok: false, seen: `${all.length} message${all.length === 1 ? "" : "s"} in ${where} since the step began, and none holds ${want}${c.from ? ` from ${c.from}` : ""}` };
}
