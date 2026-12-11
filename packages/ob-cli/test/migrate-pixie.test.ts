import { describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { FIELDS, loadProfile, MAP, migrateFromPixieSwe, parseEnvFile, V6_RETIRED, V7_RETIRED, V7_RETIRED_TREES } from "../src/index.js";

const FIXTURE = join(import.meta.dirname, "fixtures/pixie-swe-tree");

/** A project's .pixie-swe/ tree: a copy of the profile fixtures the retired pixie-swe plugin shipped. */
function pixieTree(): string {
  const root = join(mkdtempSync(join(tmpdir(), "ob-pixie-")), ".pixie-swe");
  cpSync(FIXTURE, root, { recursive: true });
  return root;
}

describe("migrate --from-pixie-swe", () => {
  it("parses profile.env lines without running them", () => {
    expect(parseEnvFile('A="x y"  # c\nB=\'q\'\nexport C=plain # note\n# D=nope\nE="$(rm -rf /)"\n')).toEqual({ A: "x y", B: "q", C: "plain", E: "$(rm -rf /)" });
  });

  it("maps every variable of every pixie-swe fixture profile into one valid profile", () => {
    const source = pixieTree();
    const dir = join(mkdtempSync(join(tmpdir(), "ob-proj-")), ".ouroboros");
    const r = migrateFromPixieSwe(source, { dir });
    expect(r.unmapped).toEqual([]);
    expect(r.written.length).toBeGreaterThan(2);
    const p = loadProfile({ dir });
    expect(p.values["source_control.trunk"]).toBe("trunk");
    // What version 7 retired is reported as dropped, and not written.
    for (const gone of ["source_control.protected_branches", "source_control.commit.header_max", "source_control.review_request.reviewer_map"]) {
      expect(p.values[gone], gone).toBeUndefined();
      expect(r.dropped, gone).toContain(`${gone}: retired by the version 7 schema, since no ob skill reads it`);
    }
    // The project-wide commands become one unit, named after the project, that holds every path. Its checks
    // are not written, since version 8 keeps them in the check skill: the report hands their commands to a person.
    const dummy = (p.values.units as Record<string, { paths: string[] }>).dummy!;
    expect(dummy.paths).toEqual(["**"]);
    expect(dummy).not.toHaveProperty("checks");
    const handed = r.manual.find((m) => m.startsWith("units.dummy.checks:"))!;
    expect(handed).toContain("check-dummy skill");
    expect(handed).toContain("dummybuild lint @dummy/<pkg>");
    expect(handed).toContain("dummybuild test @dummy/<pkg> -- <path>");
    // What version 6 kept in project.notes goes too, since version 7 has no notes; the data file still moves.
    expect(p.values["project.notes"]).toBeUndefined();
    expect(r.dropped.some((d) => d.startsWith("project.notes: retired by the version 7 schema"))).toBe(true);
    expect(existsSync(join(dir, "data/api-irrelevant-paths.txt"))).toBe(true);
    expect(p.unconfirmed.size).toBe(0);
  });

  it("lists every NOTES.md for a person, and leaves only the components ouroboros does not carry in place", () => {
    const r = migrateFromPixieSwe(pixieTree(), { dir: join(mkdtempSync(join(tmpdir(), "ob-proj-")), ".ouroboros") });
    expect(r.notes.some((n) => n.endsWith("bug-fix/NOTES.md"))).toBe(true);
    expect(r.deferred.some((d) => d.startsWith("design-adherence:"))).toBe(true);
    expect(r.dropped.some((d) => d.includes("LPS_CHECKOUT"))).toBe(true);
    const deferred = r.deferred.map((d) => d.split(":")[0]).sort();
    expect(deferred).toEqual(["design-adherence", "design-gap-loop", "proto-harness", "prototype-ux-capture"]);
    expect([...r.deferred, ...r.manual].some((d) => /later (ouroboros )?version/.test(d))).toBe(false);
  });

  it("copies no symlink, lists each with its target, and finishes the migration", () => {
    const root = mkdtempSync(join(tmpdir(), "ob-repo-"));
    const src = join(root, ".pixie-swe");
    mkdirSync(join(src, "shared"), { recursive: true });
    writeFileSync(join(src, "shared/decl.json"), '{"keep":true}');
    mkdirSync(join(src, "eval-kit/targets/t1"), { recursive: true });
    writeFileSync(join(src, "eval-kit/targets/t1/manifest.json"), JSON.stringify({ name: "t1" }));
    symlinkSync("../../../shared", join(src, "eval-kit/targets/t1/fixtures"));
    symlinkSync(".", join(src, "eval-kit/targets/t1/self"));
    symlinkSync("../../../../no-such-workspace/node_modules", join(src, "eval-kit/targets/t1/node_modules"));
    mkdirSync(join(src, "labels/declarations"), { recursive: true });
    symlinkSync("../../shared/decl.json", join(src, "labels/declarations/foo.json"));
    const dir = join(root, ".ouroboros");
    let r!: ReturnType<typeof migrateFromPixieSwe>;
    expect(() => { r = migrateFromPixieSwe(`${src}/`, { dir }); }).not.toThrow();
    expect(existsSync(join(dir, "data/evals/targets/t1/manifest.json"))).toBe(true);
    for (const l of ["evals/targets/t1/fixtures", "evals/targets/t1/self", "evals/targets/t1/node_modules", "labels/declarations/foo.json"]) {
      expect(existsSync(join(dir, "data", l))).toBe(false);
      expect(r.manual.some((m) => m.includes(`.ouroboros/data/${l}`) && m.includes("a symlink to"))).toBe(true);
    }
    // Nothing was written through a link into what it pointed at.
    expect(readFileSync(join(src, "shared/decl.json"), "utf8")).toBe('{"keep":true}');
    expect(existsSync(join(dir, "profile.yaml"))).toBe(true);
  });
  it("migrates the components V2 carries: settings to fields, engine data under .ouroboros/data/, the rest as manual", () => {
    const root = mkdtempSync(join(tmpdir(), "ob-repo-"));
    const src = join(root, ".pixie-swe");
    const w = (rel: string, text: string) => { mkdirSync(dirname(join(src, rel)), { recursive: true }); writeFileSync(join(src, rel), text); };
    w("agent-edd/profile.env", 'EDD_PLATFORM_NAME="evalhub"\nEDD_TURN_RUN_CMD="evals run <ids>"\nEDD_HAND_TUNING_ATTEMPTS=4\nEDD_PROMPT_OPT_PROFILE="shop"\nEDD_REPO_CONVENTIONS="one concern per change"\n');
    w("agent-edd-loop/profile.env", 'EDDL_GREEN_RUNS=5\nEDDL_TARGETED_RUN_CMD="plugins/pixie-swe/engines/eval-kit/bin/eval run t1 --treatment-only"\nEDDL_REPORT_HOWTO="append to ITERATION.md"\n');
    w("product-audit/profile.env", 'AUDIT_SLICES=7\nAUDIT_OUT_OF_SCOPE="the vendor checkout"\nAUDIT_PROTOTYPE_BOOT="none — a static file"\nAUDIT_PRD_SOURCE="docs/prd.md"\nAUDIT_GATE_BRIEF="gate.md"\nAUDIT_BASELINE_DIR="audits/2026-09"\n');
    w("verify-test-claim/profile.env", 'VTC_OUT_DIR="/tmp/vtc"\nVTC_CATALOG_FILE="flows.yaml"\n');
    w("coverage-catalog/profile.json", JSON.stringify({ projectRoot: "../..", surfaces: { shop: { inventory: ".pixie-swe/coverage-catalog/shop.inventory.json", evidence: "@/evidence.json" } } }));
    w("coverage-catalog/shop.inventory.json", "{}");
    w("eval-kit/targets/t1/manifest.json", JSON.stringify({ name: "t1", kind: "code-deterministic", driver: "deterministic" }));
    w("eval-kit/targets/t1/scenarios.json", "[]");
    w("eval-kit/targets/t1/gate.sh", "#!/bin/sh\nplugins/pixie-swe/engines/eval-kit/bin/eval run t1\n");
    w("eval-kit/targets/t1/reports/run-001/results.json", "{}");
    w("labels/declarations/coverage-catalog.json", JSON.stringify({ $schema: "labels/declaration@1", skill: "coverage-catalog", spaces: { walk: { axes: {}, evalCases: ["../../eval-kit/targets/t1/scenarios.json"], mapper: "../mappers/walk.mjs", goldensOut: "../../eval-kit/targets/t1/goldens.json" } } }));
    w("labels/mappers/walk.mjs", "export const toGoldens = () => ({ cases: [] });\n");
    w("prompt-opt/profile.json", JSON.stringify({ harnessCommand: ["python3", "h.py"], datasetsDir: "datasets" }));
    const dir = join(root, ".ouroboros");
    const r = migrateFromPixieSwe(src, { dir });
    expect(r.unmapped).toEqual([]);
    expect(r.deferred).toEqual([]);
    const v = loadProfile({ dir }).values;
    // Version 7 retired every setting these components mapped to; the data still moves.
    for (const gone of ["agent_evals.datasets.platform", "agent_evals.prompt.opt_profile", "audit.slices", "product.prd"]) {
      expect(v[gone], gone).toBeUndefined();
      expect(r.dropped.some((d) => d.startsWith(`${gone}: retired by the version 7 schema`)), gone).toBe(true);
    }
    expect(v["product.prototype.boot"]).toBeUndefined();
    // Engine data, copied, and still reaching what it named.
    const cov = JSON.parse(readFileSync(join(dir, "data/coverage/profile.json"), "utf8"));
    expect(resolve(dir, "data/coverage", cov.projectRoot)).toBe(root);
    expect(cov.surfaces.shop).toEqual({ inventory: ".ouroboros/data/coverage/shop.inventory.json", evidence: "@/evidence.json" });
    expect(existsSync(join(root, cov.surfaces.shop.inventory))).toBe(true);
    expect(existsSync(join(dir, "data/evals/targets/t1/manifest.json"))).toBe(true);
    expect(existsSync(join(dir, "data/evals/targets/t1/reports"))).toBe(false);
    expect(existsSync(join(dir, "data/labels/declarations/coverage-catalog.json"))).toBe(false);
    const decl = JSON.parse(readFileSync(join(dir, "data/labels/declarations/z-verification-user-simulation.json"), "utf8"));
    expect(decl.skill).toBe("z-verification-user-simulation");
    expect(decl.spaces.walk).toMatchObject({ evalCases: ["../../evals/targets/t1/scenarios.json"], mapper: "../mappers/walk.mjs", goldensOut: "../../evals/targets/t1/goldens.json" });
    expect(existsSync(resolve(dir, "data/labels/declarations", decl.spaces.walk.evalCases[0]))).toBe(true);
    const opt = JSON.parse(readFileSync(join(dir, "data/prompt-opt/profile.json"), "utf8"));
    expect(resolve(dir, "data/prompt-opt", opt.repoRoot.replace("{profile_dir}/", ""))).toBe(root);
    // What is not a direct mapping is manual, each with where it goes.
    const manual = r.manual.join("\n");
    expect(manual).toMatch(/AUDIT_GATE_BRIEF="gate\.md": .*<project\.surfaces_dir>\/<surface>\/audits\/gate-brief\.md/);
    expect(manual).toMatch(/AUDIT_BASELINE_DIR=.*audits\/<date>\/.*Req column/);
    expect(manual).toMatch(/VTC_CATALOG_FILE=.*<surface>\/catalog\.json/);
    expect(manual).toMatch(/data\/evals\/targets\/t1\/gate\.sh:2: still names a pixie-swe path/);
    expect(manual).toMatch(/run\.targeted_cmd, from agent-edd-loop.*names a pixie-swe path/);
    expect(manual).toMatch(/move its label store, ~\/\.pixie-swe\/labels\/coverage-catalog\/, to ~\/\.ouroboros\/<owner>__<repo>\/labels\/z-verification-user-simulation\//);
    expect(r.dropped.some((d) => d.includes("EDD_PROMPT_OPT_PROFILE"))).toBe(true);
  });

  it("never copies engine data over a destination that already holds some (teeth)", () => {
    const root = mkdtempSync(join(tmpdir(), "ob-repo-"));
    mkdirSync(join(root, ".pixie-swe/eval-kit/targets/t1"), { recursive: true });
    writeFileSync(join(root, ".pixie-swe/eval-kit/targets/t1/scenarios.json"), "[1]");
    mkdirSync(join(root, ".ouroboros/data/evals/targets/t1"), { recursive: true });
    writeFileSync(join(root, ".ouroboros/data/evals/targets/t1/scenarios.json"), "[2]");
    const r = migrateFromPixieSwe(join(root, ".pixie-swe"), { dir: join(root, ".ouroboros") });
    expect(readFileSync(join(root, ".ouroboros/data/evals/targets/t1/scenarios.json"), "utf8")).toBe("[2]");
    expect(r.manual.some((m) => m.includes("already holds files; merge the two by hand"))).toBe(true);
  });

  it("reports preview-deploy's remote and API switch, which version 6 kept in project.notes, as dropped", () => {
    const source = join(mkdtempSync(join(tmpdir(), "ob-pixie-")), ".pixie-swe");
    mkdirSync(join(source, "preview-deploy"), { recursive: true });
    writeFileSync(join(source, "preview-deploy/profile.env"), 'PD_REMOTE="upstream"\nPD_API_ENABLED=0\nPD_STATE_DIR="/tmp/x"\n');
    const dir = join(mkdtempSync(join(tmpdir(), "ob-proj-")), ".ouroboros");
    const r = migrateFromPixieSwe(source, { dir });
    expect(r.unmapped).toEqual([]);
    expect(loadProfile({ dir }).values["project.notes"]).toBeUndefined();
    expect(r.dropped.some((d) => d.startsWith("project.notes: retired by the version 7 schema"))).toBe(true);
    expect(r.dropped.some((d) => d.includes("PD_STATE_DIR"))).toBe(true);
  });

  it("keeps the first value on a conflict and reports it", () => {
    const source = join(mkdtempSync(join(tmpdir(), "ob-pixie-")), ".pixie-swe");
    mkdirSync(join(source, "create-pr"), { recursive: true });
    mkdirSync(join(source, "bug-fix"), { recursive: true });
    writeFileSync(join(source, "create-pr/profile.env"), 'PR_BASE_BRANCH="main"\n');
    writeFileSync(join(source, "bug-fix/profile.env"), 'BUGFIX_TRUNK="dev"\n');
    const dir = join(mkdtempSync(join(tmpdir(), "ob-proj-")), ".ouroboros");
    const r = migrateFromPixieSwe(source, { dir });
    expect(loadProfile({ dir }).values["source_control.trunk"]).toBe("main");
    expect(r.conflicts).toEqual(['source_control.trunk: kept "main" from create-pr/profile.env PR_BASE_BRANCH, ignored "dev" from bug-fix/profile.env BUGFIX_TRUNK']);
  });

  it("reports a variable with no mapping instead of dropping it silently (teeth)", () => {
    const source = join(mkdtempSync(join(tmpdir(), "ob-pixie-")), ".pixie-swe");
    mkdirSync(join(source, "create-pr"), { recursive: true });
    writeFileSync(join(source, "create-pr/profile.env"), 'PR_SOMETHING_NEW="x"\n');
    expect(migrateFromPixieSwe(source, { dir: join(mkdtempSync(join(tmpdir(), "ob-proj-")), ".ouroboros") }).unmapped).toEqual(["create-pr/profile.env PR_SOMETHING_NEW"]);
  });

  it("maps only to fields the schema defines, or to version 5 settings the version 6 migration places", () => {
    const retired = (to: string) => [...V6_RETIRED, ...V7_RETIRED, ...V7_RETIRED_TREES].some((r) => to === r || to.startsWith(`${r}.`));
    const missing = Object.entries(MAP).filter(([, r]) => "to" in r && !(r.to in FIELDS) && !retired(r.to)).map(([k]) => k);
    expect(missing).toEqual([]);
  });
});
