/**
 * The evidence checks (docs/ouroboros/implementation.md, section 12.6): one function per kind of
 * evidence file, each returning the `checks` of its `EvidenceFile`. A check that fails turns a
 * passing run into an `error`, since a run whose evidence can't be trusted says nothing about the
 * product. These are the checks of the `log`, `exchange`, `file`, `report`, `numbers`, `profile`,
 * `clip`, `trace`, `screenshot`, `timeline` and `account` kinds. The clip and screenshot checks measure through ffmpeg
 * (media.ts), as the proof skill's check-dwells.sh and judge-recording.mjs did.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { EvidenceEntry, Redactor } from "./evidence.js";
import { clipSeconds, dominantShare, findFfmpeg, motionSeries, stillsOf, type Still } from "./media.js";
import type { ClipFacts, EvidenceCheck, EvidenceFile, StepRecord } from "./run.js";

export interface CheckInput {
  dir: string;
  entry: EvidenceEntry;
  /** The steps the runner recorded. */
  steps: StepRecord[];
  startedMs: number;
  finishedMs: number;
  redact?: Redactor;
  /** For a clip, what the runner knows of the page it recorded. */
  clip?: ClipFacts;
  /** The case's settings, which a timeline file must record. */
  settings?: Record<string, string | number | boolean>;
}

/** `spawned`: the run's own spawn wrote the log; `redacted`: no secret is left in it after redaction. */
export function logChecks(i: CheckInput): EvidenceCheck[] {
  const spawned: EvidenceCheck = i.entry.origin === "written"
    ? { name: "spawned", ok: true }
    : { name: "spawned", ok: false, detail: `${i.entry.path} was copied in, not written by the run's own spawn` };
  if (!i.redact) return [spawned, { name: "redacted", ok: true, detail: "no redactor was given, so the log was not scanned" }];
  const left = i.redact(readFileSync(join(i.dir, i.entry.path), "utf8")).secrets;
  return [spawned, left.length ? { name: "redacted", ok: false, detail: `${i.entry.path} still holds a ${left.join(" and a ")} after redaction` } : { name: "redacted", ok: true }];
}

/**
 * `complete`: every expectation the run reached that sent a request has a captured response. In a
 * timeline only the steps that call the http driver and capture the exchange send one.
 */
export function exchangeChecks(i: CheckInput): EvidenceCheck[] {
  let got: unknown;
  try { got = JSON.parse(readFileSync(join(i.dir, i.entry.path), "utf8")); } catch { return [{ name: "complete", ok: false, detail: `${i.entry.path} is not JSON` }]; }
  const entries = (Array.isArray(got) ? got : []).filter((x): x is { id: unknown; response?: unknown } => !!x && typeof x === "object");
  const answered = new Set(entries.filter((x) => x.response).map((x) => String(x.id)));
  const sent = new Set(entries.map((x) => String(x.id)));
  const reached = i.steps.filter((s) => s.role === "expectation" && s.status !== "skipped" && sent.has(s.id)).map((s) => s.id);
  const missing = reached.filter((id) => !answered.has(id));
  return [missing.length ? { name: "complete", ok: false, detail: `no captured response for ${missing.join(", ")}` } : { name: "complete", ok: true }];
}

/** `written`: the file's time falls inside the run. */
export function fileChecks(i: CheckInput): EvidenceCheck[] {
  // A file the run wrote itself is written inside it; a copied one is judged by its own time.
  if (i.entry.origin === "written") return [{ name: "written", ok: true }];
  const mtime = i.entry.sourceMtimeMs;
  if (mtime === undefined) return [{ name: "written", ok: false, detail: `${i.entry.path} has no time of its own` }];
  // A filesystem's times are coarse, so a second of leeway either side.
  const ok = mtime >= i.startedMs - 1000 && mtime <= i.finishedMs + 1000;
  return [ok ? { name: "written", ok: true } : { name: "written", ok: false, detail: `${i.entry.path} was last written outside the run` }];
}

const readJson = (i: CheckInput): Record<string, unknown> | null => {
  try { const v = JSON.parse(readFileSync(join(i.dir, i.entry.path), "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
};

/**
 * `samples`: each item ran the declared number of samples in the first call; `graded`: every
 * sample carries a pass or a fail; `teeth`: the broken version, when it ran, failed. The file is an
 * `ouroboros/eval-report@1`, which the `eval` runner writes.
 */
export function reportChecks(i: CheckInput): EvidenceCheck[] {
  const doc = readJson(i);
  if (!doc || !Array.isArray(doc.rows)) return ["samples", "graded", "teeth"].map((name) => ({ name, ok: false, detail: `${i.entry.path} is not an eval report` }));
  const rows = doc.rows as { id?: unknown; first?: unknown; samples?: { pass?: unknown; void?: unknown }[] }[];
  const short = rows.filter((r) => r.first !== doc.samples).map((r) => `${String(r.id)} ran ${String(r.first)}`);
  const ungraded = rows.filter((r) => !Array.isArray(r.samples) || r.samples.some((s) => !s.void && typeof s.pass !== "boolean")).map((r) => String(r.id));
  const teeth = doc.teeth as { broken?: unknown } | undefined;
  return [
    short.length ? { name: "samples", ok: false, detail: `${short.join(", ")} of the ${String(doc.samples)} samples declared` } : { name: "samples", ok: true },
    ungraded.length ? { name: "graded", ok: false, detail: `no grade for a sample of ${ungraded.join(", ")}` } : { name: "graded", ok: true },
    !teeth ? { name: "teeth", ok: true, detail: "the broken version did not run this time" }
      : teeth.broken === "fails" ? { name: "teeth", ok: true }
      : { name: "teeth", ok: false, detail: "the broken version passed too, and an eval that passes both can't tell them apart" },
  ];
}

/** `samples`: as many numbers as declared; `same-target`: the before run's number came from the same target; `spread`: the samples' spread is recorded. */
export function numbersChecks(i: CheckInput): EvidenceCheck[] {
  const doc = readJson(i);
  if (!doc) return ["samples", "same-target", "spread"].map((name) => ({ name, ok: false, detail: `${i.entry.path} is not JSON` }));
  const values = Array.isArray(doc.values) ? doc.values.filter((v) => typeof v === "number") : [];
  const before = doc.before as { target?: unknown } | undefined;
  const spread = doc.spread as { min?: unknown; max?: unknown } | undefined;
  return [
    typeof doc.samples === "number" && values.length >= doc.samples ? { name: "samples", ok: true } : { name: "samples", ok: false, detail: `${values.length} numbers of the ${String(doc.samples)} samples declared` },
    !before ? { name: "same-target", ok: true, detail: "no before run to compare with" }
      : before.target === doc.target ? { name: "same-target", ok: true }
      : { name: "same-target", ok: false, detail: `the before run ran on ${String(before.target)} and this one on ${String(doc.target)}` },
    spread && typeof spread.min === "number" && typeof spread.max === "number" ? { name: "spread", ok: true } : { name: "spread", ok: false, detail: "the samples' spread is missing" },
  ];
}

/** `written`: the profile was written during the run; `not-empty`: it holds something. */
export function profileChecks(i: CheckInput): EvidenceCheck[] {
  const [written] = fileChecks(i);
  let size = 0;
  try { size = statSync(join(i.dir, i.entry.path)).size; } catch { /* missing is empty */ }
  return [written!, size > 0 ? { name: "not-empty", ok: true } : { name: "not-empty", ok: false, detail: `${i.entry.path} is empty` }];
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const NO_FFMPEG = "no ffmpeg with the tblend, signalstats and metadata filters was found, so the frames were not measured; ob tools ensure ffmpeg installs one";
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * `size`: the clip is at least the smallest real clip; `length`: it lasts as long as the page it
 * recorded was open, within 2 seconds; `holds`: there is a hold of at least 90% of the action dwell
 * for each action, as check-dwells.sh counted them; `max-hold`: no still lasts longer than the
 * longest hold, and the one that shows the end state no longer than that and the runner's end hold; `end-frame`:
 * the frame the end-frame offset before the end comes after the last assertion held; `on-screen`:
 * when the case says no assertion reads its claim, the recording judge answered that the clip shows it.
 */
export function clipChecks(i: CheckInput): EvidenceCheck[] {
  const f = i.clip;
  const file = join(i.dir, i.entry.path);
  let bytes = 0;
  try { bytes = statSync(file).size; } catch { /* missing is empty */ }
  if (!f) {
    const why = `the runner gave no times for ${i.entry.path}, so it can't be checked`;
    return [bytes > 0 ? { name: "size", ok: true, detail: `${bytes} bytes` } : { name: "size", ok: false, detail: `${i.entry.path} is empty` },
      ...["length", "holds", "max-hold", "end-frame", "on-screen"].map((name) => ({ name, ok: false, detail: why }))];
  }
  const r = f.rules;
  const out: EvidenceCheck[] = [bytes >= r.minBytes
    ? { name: "size", ok: true, detail: `${bytes} bytes` }
    : { name: "size", ok: false, detail: `${i.entry.path} is ${bytes} bytes, under the ${r.minBytes} of the smallest real clip, so the capture failed` }];
  const ffmpeg = findFfmpeg(r.ffmpeg);
  const seconds = ffmpeg ? clipSeconds(ffmpeg, file) : null;
  const series = ffmpeg && seconds ? motionSeries(ffmpeg, file) : null;
  if (!ffmpeg || !seconds || !series) {
    const why = !ffmpeg ? NO_FFMPEG : `ffmpeg could not read ${i.entry.path}`;
    out.push(...["length", "holds", "max-hold"].map((name) => ({ name, ok: false, detail: why })));
  } else {
    const open = (f.endMs - f.startMs) / 1000;
    out.push(Math.abs(seconds - open) <= 2
      ? { name: "length", ok: true, detail: `${seconds.toFixed(1)} s, for a page open ${open.toFixed(1)} s` }
      : { name: "length", ok: false, detail: `the clip lasts ${seconds.toFixed(1)} s, and the page was open for ${open.toFixed(1)} s, so it did not record the whole run` });
    const stills = stillsOf(series, seconds);
    const need = (r.dwellMs * 0.9) / 1000;
    const holds = stills.filter((s) => s.for >= need).length;
    const counted = `${plural(holds, "hold")} of at least ${need.toFixed(1)} s for ${plural(f.actions, "action")}`;
    out.push(holds >= f.actions ? { name: "holds", ok: true, detail: counted } : { name: "holds", ok: false, detail: `${counted}, so a viewer can't check each action` });
    // The still that shows the end state holds through the runner's end hold, so it may last that much longer.
    // It is the one under the moment the end hold began, placed by counting back from the clip's end,
    // which is when the page closed; the last still, which closing the page can leave, is treated the same.
    const holdFrom = seconds - (f.endMs - (f.lastAssertionMs ?? f.endMs - f.endHoldMs)) / 1000;
    const endState = (s: Still) => s === stills.at(-1) || (holdFrom >= s.at && holdFrom <= s.at + s.for);
    const limit = (s: Still) => r.maxDwellMs + (endState(s) ? f.endHoldMs : 0);
    const long = stills.find((s) => s.for * 1000 > limit(s));
    out.push(long
      ? { name: "max-hold", ok: false, detail: `a still of ${long.for.toFixed(1)} s at ${long.at.toFixed(1)} s, longer than the ${secs(limit(long))} ${endState(long) ? "the end state may hold" : "a hold may last"}` }
      : { name: "max-hold", ok: true, detail: `the longest still is ${Math.max(0, ...stills.map((s) => s.for)).toFixed(1)} s` });
  }
  if (f.lastAssertionMs === undefined) out.push({ name: "end-frame", ok: true, detail: "no assertion ran, so the end frame waits for none" });
  else {
    const frameAt = f.endMs - r.endframeSeconds * 1000;
    out.push(frameAt >= f.lastAssertionMs
      ? { name: "end-frame", ok: true, detail: `the frame ${r.endframeSeconds} s before the end comes ${secs(frameAt - f.lastAssertionMs)} after the last assertion held` }
      : { name: "end-frame", ok: false, detail: `the frame ${r.endframeSeconds} s before the end was captured ${secs(f.lastAssertionMs - frameAt)} before the last assertion held, so the clip ends before it shows the end state` });
  }
  if (!f.claimOnScreen) out.push({ name: "on-screen", ok: true, detail: "an assertion reads the claim, so no judge was asked" });
  else if (f.onScreen?.verdict === "yes") out.push({ name: "on-screen", ok: true, detail: f.onScreen.why });
  else out.push({ name: "on-screen", ok: false, detail: f.onScreen ? `the recording judge answered that the clip does not show the claim: ${f.onScreen.why}` : "no recording judge answered" });
  return out;
}

/** The time a file was last written: its source's, when it was copied in. */
const writtenAt = (i: CheckInput): number | undefined => {
  if (i.entry.sourceMtimeMs !== undefined) return i.entry.sourceMtimeMs;
  try { return statSync(join(i.dir, i.entry.path)).mtimeMs; } catch { return undefined; }
};

/** `written`: the trace was written during the run; `readable`: it is a zip that holds a Playwright trace. */
export function traceChecks(i: CheckInput): EvidenceCheck[] {
  const [written] = fileChecks(i);
  let head = Buffer.alloc(0);
  try { head = readFileSync(join(i.dir, i.entry.path)); } catch { /* missing */ }
  const zip = head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  return [written!, zip && head.includes(".trace")
    ? { name: "readable", ok: true }
    : { name: "readable", ok: false, detail: `${i.entry.path} is not a zip that holds a Playwright trace` }];
}

/**
 * `during-step`: the screenshot was taken during the run, after an assertion held; `not-blank`: no
 * one color covers more than 99% of it.
 */
export function screenshotChecks(i: CheckInput): EvidenceCheck[] {
  const at = writtenAt(i);
  const held = i.steps.filter((s) => s.role === "expectation" && s.status === "ok" && s.at).map((s) => Date.parse(s.at!) + (s.tookMs ?? 0));
  const during = at !== undefined && at <= i.finishedMs + 1000 && held.some((h) => h <= at + 1000);
  const out: EvidenceCheck[] = [during ? { name: "during-step", ok: true } : { name: "during-step", ok: false, detail: `${i.entry.path} was taken before any assertion held, so it shows no state the run checked` }];
  const ffmpeg = findFfmpeg();
  const share = ffmpeg ? dominantShare(ffmpeg, join(i.dir, i.entry.path)) : null;
  if (share === null) out.push({ name: "not-blank", ok: false, detail: ffmpeg ? `ffmpeg could not read ${i.entry.path}` : NO_FFMPEG });
  else out.push(share <= 0.99 ? { name: "not-blank", ok: true } : { name: "not-blank", ok: false, detail: `one color covers ${Math.round(share * 100)}% of ${i.entry.path}, so it shows nothing` });
  return out;
}

/**
 * `observed`: each expectation that held has an observation that held, read inside its `within`;
 * `watched`: each `never` that held was observed until its `during` was up; `settings`: the file
 * records every setting the case changed, with its value. Times are the run's clock's, as the
 * timeline runner wrote them.
 */
export function timelineChecks(i: CheckInput): EvidenceCheck[] {
  const doc = readJson(i);
  const lines = Array.isArray(doc?.steps) ? (doc!.steps as { id?: unknown; startedAt?: unknown; allowedMs?: unknown; observations?: { ok?: unknown; at?: unknown }[] }[]) : null;
  if (!doc || !lines) return ["observed", "watched", "settings"].map((name) => ({ name, ok: false, detail: `${i.entry.path} is not a timeline` }));
  const line = (id: string) => lines.find((l) => l.id === id);
  const times = (l: ReturnType<typeof line>) => ({ from: Date.parse(String(l?.startedAt)), allowed: Number(l?.allowedMs), seen: (Array.isArray(l?.observations) ? l!.observations : []).map((o) => ({ ok: o.ok === true, at: Date.parse(String(o.at)) })) });
  const unobserved = i.steps.filter((s) => s.role === "expectation" && s.status === "ok").filter((s) => {
    const t = times(line(s.id));
    return !t.seen.some((o) => o.ok && o.at >= t.from && o.at <= t.from + t.allowed);
  }).map((s) => s.id);
  const cut = i.steps.filter((s) => s.role === "never" && s.status === "ok").filter((s) => {
    const t = times(line(s.id));
    const end = Math.max(-Infinity, ...t.seen.map((o) => o.at));
    return !(end >= t.from + t.allowed);
  }).map((s) => s.id);
  const recorded = (doc.settings && typeof doc.settings === "object" ? doc.settings : {}) as Record<string, unknown>;
  const missing = Object.entries(i.settings ?? {}).filter(([k, v]) => recorded[k] !== v).map(([k]) => k);
  return [
    unobserved.length ? { name: "observed", ok: false, detail: `no observation that held inside its window for ${unobserved.join(", ")}` } : { name: "observed", ok: true },
    cut.length ? { name: "watched", ok: false, detail: `the window of ${cut.join(", ")} was not watched to its end` } : { name: "watched", ok: true },
    missing.length ? { name: "settings", ok: false, detail: `the timeline does not record the setting${missing.length === 1 ? "" : "s"} ${missing.join(", ")}` } : { name: "settings", ok: true },
  ];
}

/**
 * `driver-evidence`: every step the agent reached has at least one call it made through a driver;
 * `second-judge`: the second judge, given the account and no tools, agrees with an agent that
 * answered pass. The file is an `ouroboros/account@1`, which the `agent` runner writes. An agent
 * that answered fail needs no second judge, since only a pass can be turned into an `error`.
 */
export function accountChecks(i: CheckInput): EvidenceCheck[] {
  const doc = readJson(i);
  const lines = Array.isArray(doc?.steps) ? (doc!.steps as { id?: unknown; calls?: unknown }[]) : null;
  if (!doc || !lines) return ["driver-evidence", "second-judge"].map((name) => ({ name, ok: false, detail: `${i.entry.path} is not an agent's account` }));
  const reached = i.steps.filter((s) => s.status !== "skipped").map((s) => s.id);
  const bare = reached.filter((id) => { const l = lines.find((x) => x.id === id); return !l || !Array.isArray(l.calls) || !l.calls.length; });
  const evidence: EvidenceCheck = bare.length
    ? { name: "driver-evidence", ok: false, detail: `no driver call backs ${bare.join(", ")}, so the agent's account of ${bare.length === 1 ? "it" : "them"} rests on nothing a driver saw` }
    : { name: "driver-evidence", ok: true };
  const judge = doc.judge as { verdict?: unknown; why?: unknown; skipped?: unknown } | undefined;
  let second: EvidenceCheck;
  if (doc.verdict !== "pass") second = { name: "second-judge", ok: true, detail: "the agent answered fail, so no second judge was asked" };
  else if (judge && typeof judge.skipped === "string") second = { name: "second-judge", ok: true, detail: `not asked: ${judge.skipped}` };
  else if (judge?.verdict === "yes") second = { name: "second-judge", ok: true, ...(typeof judge.why === "string" && judge.why ? { detail: judge.why } : {}) };
  else if (judge?.verdict === "no") second = { name: "second-judge", ok: false, detail: `the agent answered pass and the second judge answered no${typeof judge.why === "string" && judge.why ? `: ${judge.why}` : ""}` };
  else second = { name: "second-judge", ok: false, detail: "the agent answered pass and no second judge answered" };
  return [evidence, second];
}

const CHECKS: Partial<Record<EvidenceFile["kind"], (i: CheckInput) => EvidenceCheck[]>> = {
  log: logChecks, exchange: exchangeChecks, file: fileChecks, report: reportChecks, numbers: numbersChecks, profile: profileChecks,
  clip: clipChecks, trace: traceChecks, screenshot: screenshotChecks, timeline: timelineChecks, account: accountChecks,
};

/** The evidence file with its checks; a kind with no checks yet carries none. */
export function checkEvidence(i: CheckInput): EvidenceFile {
  const checks = CHECKS[i.entry.kind]?.(i) ?? [];
  const leaked = checks.some((c) => c.name === "redacted" && !c.ok);
  return { kind: i.entry.kind, path: i.entry.path, publish: i.entry.publish && !leaked, checks };
}
