// The outside reader's own test: real messages with the owner's verdict, each read three times by
// `ob prose read` (through tests/ouroboros/lib/outside-reader.mjs), one row per requirement.
//
//   follow: "fail"|"pass"   condition 1 (at most 21% of units flagged as an unknown word, a
//                           pointer or a phrase) fails or holds in at least 2 of the 3 reads
//   need:   "fail"|"pass"   condition 2 (at most 20% of words in units the reader could do without)
//   flagged: "<words>"      the unit holding these words is flagged in at least 2 of the 3 reads
//   longer: true            the rewrite has more words than its first text, `first` (condition 3)
//   shorter: true           the rewrite has fewer words than its first text, `first`, by wc -w
//   every example           how far its three reads' shares on the first question lie apart, logged
//
// With broken set, the outside reader's instructions are naive.md and naive-needs.md, which let
// everything through, and only the rows that need a finding are returned: all of them must fail.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FOLLOW_LINE, SPARE_LINE, outsideRead } from "../../../../lib/outside-reader.mjs";

const READS = 3;
const STEADY = 0.2;
const pct = (x) => `${Math.round(100 * x)}%`;

function reads(targetDir, s, broken, runDir) {
  const text = readFileSync(join(targetDir, s.message), "utf8");
  const env = broken ? { OB_PROSE_READER_FILE: join(targetDir, "naive.md"), OB_PROSE_NEEDS_FILE: join(targetDir, "naive-needs.md") } : {};
  const opts = {
    seen: (s.seen ?? []).map((f) => join(targetDir, f)),
    job: s.job ? join(targetDir, s.job) : undefined,
    profileDir: join(targetDir, s.profile ?? "profile"),
    env,
  };
  const out = [];
  for (let i = 0; i < READS; i++) {
    const r = outsideRead(text, opts);
    const line = `  ${s.id} read ${i + 1}: ${r.error ? `error ${r.error}` : `cannot follow ${pct(r.keyShare)}, could do without ${pct(r.spareShare)}, ${r.words} words`}\n`;
    process.stderr.write(line);
    // The engine keeps only each row's verdict, so every read's shares are kept beside the report.
    if (runDir) try { appendFileSync(join(runDir, "reads.log"), line); } catch { /* the report still has the rows */ }
    out.push(r);
  }
  return out;
}

const note = (runDir, line) => { process.stderr.write(line); if (runDir) try { appendFileSync(join(runDir, "reads.log"), line); } catch { /* the rows still stand */ } };
const twoOfThree = (rs, test) => rs.filter((r) => !r.error && test(r)).length >= 2;
const shares = (rs, key) => rs.map((r) => (r.error ? "error" : pct(r[key]))).join(", ");

export function gradeDeterministic({ targetDir, scenarios, broken, runDir }) {
  const rows = [];
  for (const s of scenarios) {
    const needsFinding = s.follow === "fail" || s.need === "fail" || Boolean(s.flagged);
    if (broken && !needsFinding) continue;
    const rs = reads(targetDir, s, broken, runDir);
    const keyShares = `first question ${shares(rs, "keyShare")}`;
    if (s.follow) {
      const want = s.follow === "pass";
      rows.push({ id: `${s.id}: ${want ? "meets" : "fails"} condition 1`, pass: twoOfThree(rs, (r) => (r.keyShare <= FOLLOW_LINE) === want), detail: keyShares });
    }
    if (s.need) {
      const want = s.need === "pass";
      rows.push({ id: `${s.id}: ${want ? "meets" : "fails"} condition 2`, pass: twoOfThree(rs, (r) => (r.spareShare <= SPARE_LINE) === want), detail: `second question ${shares(rs, "spareShare")}` });
    }
    if (s.flagged) {
      const hit = (r) => r.findings.some((f) => f.unit.includes(s.flagged) && ["word", "pointer", "phrase", "who", "meaning", "packed"].includes(f.kind));
      rows.push({ id: `${s.id}: the unit with "${s.flagged}" is flagged`, pass: twoOfThree(rs, hit), detail: rs.map((r) => (r.error ? "error" : hit(r) ? "flagged" : "missed")).join(", ") });
    }
    if (broken) continue;
    if (s.shorter) {
      const count = (f) => readFileSync(join(targetDir, f), "utf8").split(/\s+/).filter(Boolean).length;
      rows.push({ id: `${s.id}: fewer words than its first text`, pass: count(s.message) < count(s.first), detail: `${count(s.message)} words against ${count(s.first)}` });
    }
    if (s.longer) {
      // The chain is not used: the rewrite's words are compared with its first text's here, so the
      // condition is checked even when a read of the first text would have passed.
      const first = readFileSync(join(targetDir, s.first), "utf8").split(/\s+/).filter(Boolean).length;
      const words = rs.find((r) => !r.error)?.words;
      rows.push({ id: `${s.id}: fails condition 3, longer than its first text`, pass: words !== undefined && words > first, detail: `${words} words against ${first}` });
    }
    // How far the three reads lie apart is logged, not graded: in four runs, one read in about
    // thirty swung past 20 points on some example, a different one each run, while every
    // requirement above held 2 of 3 (see the pull request's decision).
    const ok = rs.filter((r) => !r.error).map((r) => r.keyShare);
    const spread = ok.length === READS ? Math.max(...ok) - Math.min(...ok) : NaN;
    note(runDir, `  ${s.id}: three reads ${spread <= STEADY ? "lie within" : "swing past"} 20 points on the first question (${keyShares})\n`);
  }
  return rows;
}
