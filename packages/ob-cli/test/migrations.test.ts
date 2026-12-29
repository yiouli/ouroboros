import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { envName, FIELDS, flatten, loadProfile, migrateProfile, MIGRATIONS, sectionOf, skillNames, V2_MOVES, V3_RETIRED, V5_RETIRED, V6_RETIRED, V7_PERSONAL, V7_RETIRED, V7_RETIRED_TREES, type Tree } from "../src/index.js";
import { fixture, profileDirWith, read } from "./helpers.js";

/** Every setting that lived under a skill's name in version 1, and the topic key it moves to. */
const SPEC: [string, string][] = [
  ["skills.fix.reporter_fixtures", "bugfix.reporter_fixtures"],
  ["skills.z-source-control-create-pr.branch_form", "source_control.branch_form"],
  ["skills.z-source-control-create-pr.commit.types", "source_control.commit.types"],
  ["skills.z-source-control-create-pr.commit.header_max", "source_control.commit.header_max"],
  ["skills.z-source-control-create-pr.commit.line_cap", "source_control.commit.line_cap"],
  ["skills.z-source-control-create-pr.commit.scope_rule", "source_control.commit.scope_rule"],
  ["skills.z-source-control-create-pr.commit.trailers", "source_control.commit.trailers"],
  ["skills.z-source-control-create-pr.reviewer_teams.frontend", "source_control.reviewer_teams.frontend"],
  ["skills.z-source-control-create-pr.reviewer_teams.backend", "source_control.reviewer_teams.backend"],
  ["skills.z-source-control-create-pr.frontend_paths", "source_control.frontend_paths"],
  ["skills.z-source-control-land.review_channel.id", "source_control.review_request.review_channel.id"],
  ["skills.z-source-control-land.review_channel.name", "source_control.review_request.review_channel.name"],
  ["skills.z-source-control-land.ownership.doc", "source_control.review_request.ownership.doc"],
  ["skills.z-source-control-land.ownership.ref", "source_control.review_request.ownership.ref"],
  ["skills.z-source-control-land.reviewer_map", "source_control.review_request.reviewer_map"],
  ["skills.z-source-control-land.reviewer_fallback", "source_control.review_request.reviewer_fallback"],
  ["skills.z-source-control-land.max_reviewers", "source_control.review_request.max_reviewers"],
  ["skills.z-source-control-land.approval_reactions", "source_control.review_request.approval_reactions"],
  ["skills.z-source-control-land.bot_logins", "source_control.review_request.bot_logins"],
  ["skills.z-source-control-land.gating_bots", "source_control.review_request.gating_bots"],
  ["skills.z-source-control-land.merge_method", "source_control.merge.method"],
  ["skills.z-source-control-land.head_branch_deleted_on_merge", "source_control.merge.head_branch_deleted_on_merge"],
  ["skills.z-source-control-land.known_flakes", "source_control.merge.known_flakes"],
  ["skills.z-source-control-land.gh_poll_seconds", "source_control.merge.gh_poll_seconds"],
  ["skills.z-source-control-land.slack_poll_seconds", "source_control.merge.slack_poll_seconds"],
  ["skills.z-source-control-land.max_flake_reruns", "source_control.merge.max_flake_reruns"],
  ["skills.z-source-control-land.nudge_after_hours", "source_control.merge.nudge_after_hours"],
  ["skills.z-source-control-long-lived-branch.branch", "source_control.long_lived_branch.branch"],
  ["skills.z-source-control-long-lived-branch.trailer_key", "source_control.long_lived_branch.trailer_key"],
  ["skills.z-source-control-long-lived-branch.tooling_paths", "source_control.long_lived_branch.tooling_paths"],
  ["skills.z-source-control-long-lived-branch.shared_paths", "source_control.long_lived_branch.shared_paths"],
  ["skills.z-source-control-long-lived-branch.remote", "source_control.long_lived_branch.remote"],
  ["skills.z-source-control-long-lived-branch.lock_prefix", "source_control.long_lived_branch.lock_prefix"],
  ["skills.z-source-control-long-lived-branch.ci_check_cmd", "source_control.long_lived_branch.ci_check_cmd"],
  ["skills.z-source-control-long-lived-branch.carve.allowed_authors", "source_control.long_lived_branch.carve.allowed_authors"],
  ["skills.z-source-control-long-lived-branch.carve.subject_pattern", "source_control.long_lived_branch.carve.subject_pattern"],
  ["skills.z-development-system-design.docs", "design.docs"],
  ["skills.z-development-system-design.review_models", "design.review_models"],
  ["skills.z-source-control-stats.bases", "source_control.stats.bases"],
  ["skills.z-source-control-stats.extra_datagen_re", "source_control.stats.extra_datagen_re"],
  ["skills.z-verification-code-review.structure_doc", "code_review.structure_doc"],
  ["skills.z-verification-code-review.sections.backend", "code_review.sections.backend"],
  ["skills.z-verification-code-review.sections.backend_exclude", "code_review.sections.backend_exclude"],
  ["skills.z-verification-code-review.sections.database", "code_review.sections.database"],
  ["skills.z-verification-code-review.sections.frontend", "code_review.sections.frontend"],
  ["skills.z-verification-code-review.sections.testing", "code_review.sections.testing"],
  ["skills.z-verification-code-review.rule_docs.readability", "code_review.rule_docs.readability"],
  ["skills.z-verification-code-review.rule_docs.casing", "code_review.rule_docs.casing"],
  ["skills.z-verification-code-review.rule_docs.barrel_files", "code_review.rule_docs.barrel_files"],
  ["skills.z-verification-code-review.db.codegen_config", "code_review.db.codegen_config"],
  ["skills.z-verification-code-review.db.query_tool", "code_review.db.query_tool"],
  ["skills.z-verification-code-review.helpers.env_boolean", "code_review.helpers.env_boolean"],
  ["skills.z-verification-code-review.helpers.query_boolean", "code_review.helpers.query_boolean"],
  ["skills.z-devops-deploy.shared_env.name", "deploy.shared_env.name"],
  ["skills.z-devops-deploy.shared_env.url", "deploy.shared_env.url"],
  ["skills.z-devops-deploy.shared_env.runbook", "deploy.shared_env.runbook"],
  ["skills.z-devops-deploy.shared_env.version_check", "deploy.shared_env.version_check"],
  ["skills.z-devops-deploy.remote", "deploy.remote"],
  ["skills.z-devops-deploy.preview.api_enabled", "deploy.preview.api_enabled"],
  ["skills.z-devops-deploy.preview.api_irrelevant_paths", "deploy.preview.api_irrelevant_paths"],
  ["skills.z-devops-deploy.preview.pointer_branch", "deploy.preview.pointer_branch"],
  ["skills.z-devops-deploy.preview.build_tag_glob", "deploy.preview.build_tag_glob"],
  ["skills.z-devops-deploy.preview.ecr_repo", "deploy.preview.ecr_repo"],
  ["skills.z-devops-deploy.preview.aws_profile", "deploy.preview.aws_profile"],
  ["skills.z-devops-deploy.preview.aws_region", "deploy.preview.aws_region"],
  ["skills.z-devops-deploy.preview.dispatch_repo", "deploy.preview.dispatch_repo"],
  ["skills.z-devops-deploy.preview.dispatch_workflow", "deploy.preview.dispatch_workflow"],
  ["skills.z-devops-deploy.preview.dispatch_stack", "deploy.preview.dispatch_stack"],
  ["skills.z-devops-deploy.preview.ecs_cluster", "deploy.preview.ecs_cluster"],
  ["skills.z-devops-deploy.preview.ecs_service", "deploy.preview.ecs_service"],
  ["skills.z-devops-deploy.preview.health_url", "deploy.preview.health_url"],
  ["skills.z-devops-deploy.preview.migration_dirs", "deploy.preview.migration_dirs"],
  ["skills.z-devops-deploy.preview.schema_ref_cmd", "deploy.preview.schema_ref_cmd"],
  ["skills.z-devops-deploy.preview.web_enabled", "deploy.preview.web_enabled"],
  ["skills.z-devops-deploy.preview.vercel_scope", "deploy.preview.vercel_scope"],
  ["skills.z-devops-deploy.preview.vercel_org_id", "deploy.preview.vercel_org_id"],
  ["skills.z-devops-deploy.preview.vercel_project_id", "deploy.preview.vercel_project_id"],
  ["skills.z-devops-deploy.preview.web_public_env_file", "deploy.preview.web_public_env_file"],
  ["skills.z-devops-deploy.preview.web_required_https_vars", "deploy.preview.web_required_https_vars"],
  ["skills.z-devops-deploy.preview.web_commit_var", "deploy.preview.web_commit_var"],
  ["skills.z-devops-deploy.preview.web_post_hook", "deploy.preview.web_post_hook"],
  ["skills.z-devops-deploy.preview.watch_timeout_secs", "deploy.preview.watch_timeout_secs"],
  ["skills.z-verification-e2e-proof.recorder", "proof.recorder"],
  ["skills.z-verification-e2e-proof.record_cmd", "proof.record_cmd"],
  ["skills.z-verification-e2e-proof.viewport.width", "proof.viewport.width"],
  ["skills.z-verification-e2e-proof.viewport.height", "proof.viewport.height"],
  ["skills.z-verification-e2e-proof.gif.fps", "proof.gif.fps"],
  ["skills.z-verification-e2e-proof.gif.width", "proof.gif.width"],
  ["skills.z-verification-e2e-proof.action_dwell_ms", "proof.action_dwell_ms"],
  ["skills.z-verification-e2e-proof.max_action_dwell_ms", "proof.max_action_dwell_ms"],
  ["skills.z-verification-e2e-proof.min_clip_bytes", "proof.min_clip_bytes"],
  ["skills.z-verification-e2e-proof.endframe_seconds", "proof.endframe_seconds"],
  ["skills.z-verification-e2e-proof.selector_timeout_ms", "proof.selector_timeout_ms"],
  ["skills.z-development-agent-edd.datasets.platform", "agent_evals.datasets.platform"],
  ["skills.z-development-agent-edd.datasets.pull_cmd", "agent_evals.datasets.pull_cmd"],
  ["skills.z-development-agent-edd.datasets.draft_dir", "agent_evals.datasets.draft_dir"],
  ["skills.z-development-agent-edd.datasets.sync_cmd", "agent_evals.datasets.sync_cmd"],
  ["skills.z-development-agent-edd.run.turn_cmd", "agent_evals.run.turn_cmd"],
  ["skills.z-development-agent-edd.run.sabotage_flag", "agent_evals.run.sabotage_flag"],
  ["skills.z-development-agent-edd.run.gate_cmd", "agent_evals.run.gate_cmd"],
  ["skills.z-development-agent-edd.run.suite_cmd", "agent_evals.run.suite_cmd"],
  ["skills.z-development-agent-edd.run.targeted_cmd", "agent_evals.run.targeted_cmd"],
  ["skills.z-development-agent-edd.run.full_suite_cmd", "agent_evals.run.full_suite_cmd"],
  ["skills.z-development-agent-edd.prompt.override_env_var", "agent_evals.prompt.override_env_var"],
  ["skills.z-development-agent-edd.prompt.opt_profile", "agent_evals.prompt.opt_profile"],
  ["skills.z-development-agent-edd.prompt.hand_tuning_attempts", "agent_evals.prompt.hand_tuning_attempts"],
  ["skills.z-development-agent-edd.prompt.promote_howto", "agent_evals.prompt.promote_howto"],
  ["skills.z-development-agent-edd.loop.green_runs", "agent_evals.loop.green_runs"],
  ["skills.z-development-agent-edd.loop.red_inventory_howto", "agent_evals.loop.red_inventory_howto"],
  ["skills.z-verification-product-audit.out_of_scope", "audit.out_of_scope"],
  ["skills.z-verification-product-audit.security_rules", "audit.security_rules"],
  ["skills.z-verification-product-audit.slices", "audit.slices"],
  ["skills.z-verification-product-audit.sweep.settle_ms", "audit.sweep.settle_ms"],
  ["skills.z-verification-product-audit.sweep.step_ms", "audit.sweep.step_ms"],
  ["skills.z-verification-product-audit.sweep.eval_timeout_ms", "audit.sweep.eval_timeout_ms"],
  ["skills.z-verification-product-audit.sweep.max_attempts", "audit.sweep.max_attempts"],
  ["skills.z-verification-product-audit.chromium_path", "audit.chromium_path"],
  ["skills.z-verification-clean-claude-env.token_file", "machine.test_token_file"],
];

const sample = (type: unknown): unknown => {
  if (typeof type !== "string") return (type as { enum: string[] }).enum[0];
  return { string: "x", integer: 7, boolean: true, "string[]": ["a", "b"], map: { k: "v" } }[type];
};
const setPath = (tree: Tree, path: string, value: unknown) => {
  const parts = path.split(".");
  let node = tree;
  for (const p of parts.slice(0, -1)) node = (node[p] ??= {}) as Tree;
  node[parts.at(-1)!] = value;
};
const v1 = (): Tree => parse(fixture("profiles/v1/profile.yaml")) as Tree;

describe("the version 2 key map", () => {
  it("is the table the design lists", () => {
    expect(Object.entries(V2_MOVES).filter(([k]) => !k.endsWith(".notes"))).toEqual(SPEC);
  });

  it("moves every setting that lived under a skill, with its value", () => {
    const input: Tree = { schema_version: 1, core: { project: { name: "shop" } } };
    for (const [old, to] of SPEC) setPath(input, old, sample(FIELDS[to]?.type ?? "string"));
    const out = MIGRATIONS[1]!(input);
    const flat = flatten(out);
    for (const [old, to] of SPEC) {
      expect(flat[to], `${old} -> ${to}`).toEqual(sample(FIELDS[to]?.type ?? "string"));
      expect(flat[old], old).toBeUndefined();
    }
    expect(out).not.toHaveProperty("skills");
    expect(out).not.toHaveProperty("core");
  });

  it("defines every new key and none of the old ones", () => {
    const retired = (to: string) => V3_RETIRED.some((r) => to.startsWith(`${r}.`)) || [...V5_RETIRED, ...V6_RETIRED, ...V7_RETIRED, ...V7_RETIRED_TREES].some((r) => to === r || to.startsWith(`${r}.`));
    for (const [, to] of SPEC) if (!retired(to)) expect(FIELDS[to], to).toBeDefined();
    expect(Object.keys(FIELDS).filter((k) => k.startsWith("skills.") || k.startsWith("core."))).toEqual([]);
  });

  it("marks the reader's six settings, and only them, personal", () => {
    expect(Object.keys(FIELDS).filter((k) => FIELDS[k]!.personal)).toEqual(V7_PERSONAL);
  });
});

describe("the v1 to v2 migration", () => {
  it("lifts every section under core to the top level", () => {
    const out = MIGRATIONS[1]!({ schema_version: 1, core: { project: { name: "shop" }, tracker: { kind: "github" } } });
    expect(out).toEqual({ schema_version: 1, project: { name: "shop" }, tracker: { kind: "github" } });
  });

  it("joins the notes of every source-control skill into source_control.notes, after any text already there", () => {
    const out = MIGRATIONS[1]!({
      core: { source_control: { notes: "Existing." } },
      skills: {
        "z-source-control-stats": { notes: "S" },
        "z-source-control-land": { notes: "L" },
        "z-source-control-create-pr": { notes: "P" },
        "z-source-control-long-lived-branch": { notes: "B" },
      },
    });
    expect((out.source_control as Tree).notes).toBe("Existing.\n\nP\n\nL\n\nB\n\nS");
  });

  it("sends the other skills' notes to their topic, after the core notes of the same name", () => {
    const out = MIGRATIONS[1]!({
      core: { proof: { notes: "C" } },
      skills: { fix: { notes: "F" }, "z-devops-deploy": { notes: "D" }, "z-verification-e2e-proof": { notes: "P" }, "z-verification-clean-claude-env": { notes: "T" } },
    });
    expect(out).toEqual({ proof: { notes: "C\n\nP" }, bugfix: { notes: "F" }, deploy: { notes: "D" }, machine: { notes: "T" } });
  });

  it("keeps a value no rule places in source_control.notes, with its old path", () => {
    const out = MIGRATIONS[1]!({ skills: { "z-old-skill": { thing: { deep: 3 } } } });
    expect((out.source_control as Tree).notes).toBe("Unplaced by the version 2 migration: skills.z-old-skill.thing.deep was 3.");
    expect(out).not.toHaveProperty("skills");
  });

  it("carries meta.unconfirmed along each move and forgets a path it cannot place", () => {
    const out = MIGRATIONS[1]!({
      core: { source_control: { trunk: "main" } },
      skills: { "z-source-control-create-pr": { commit: { line_cap: 250 } } },
      meta: { unconfirmed: ["core.source_control.trunk", "skills.z-source-control-create-pr.commit.line_cap", "skills.z-gone.x"] },
    });
    expect((out.meta as Tree).unconfirmed).toEqual(["source_control.trunk", "source_control.commit.line_cap"]);
  });

  it("leaves the input tree untouched", () => {
    const input = v1();
    const before = JSON.stringify(input);
    MIGRATIONS[1]!(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("reads the v1 fixture as the current version, and ob profile migrate writes it as the v3 fixture at that version", () => {
    const dir = profileDirWith({ "profile.yaml": fixture("profiles/v1/profile.yaml") });
    const p = loadProfile({ dir });
    expect(p.notices).toEqual([expect.stringMatching(/profile.yaml is at schema v1; ob reads it as v9, and ob profile migrate writes it$/)]);
    expect(p.values["source_control.trunk"]).toBe("main");
    expect(p.values["communication.glossary"]).toBeUndefined();
    expect(read(dir, "profile.yaml")).toBe(fixture("profiles/v1/profile.yaml"));
    expect(migrateProfile({ dir })).toEqual([expect.stringMatching(/migrated .*profile.yaml from schema v1 to v9$/)]);
    const v3 = parse(fixture("profiles/v3/profile.yaml")) as Tree;
    expect(parse(read(dir, "profile.yaml"))).toEqual({ ...[3, 4, 5, 6, 7, 8].reduce((t, v) => MIGRATIONS[v]!(t, "shared"), v3), schema_version: 9 });
  });

  it("migrates a local file that holds a core section and a personal skill setting, recording its own version", () => {
    const dir = profileDirWith({
      "profile.yaml": fixture("profiles/v1/profile.yaml"),
      "profile.local.yaml": "core:\n  machine: { local_stack: allowed }\nskills:\n  z-devops-deploy: { preview: { aws_profile: acme-dev } }\n",
    });
    // Version 6 keeps both retired settings in the personal part's project.notes; version 7 keeps only
    // the reader's settings there, so the notes go with them.
    const six = [1, 2, 3, 4, 5].reduce((t, v) => MIGRATIONS[v]!(t, "personal"), parse(read(dir, "profile.local.yaml")) as Tree);
    expect(getNotes(six)).toContain('machine.local_stack was "allowed".');
    expect(getNotes(six)).toContain('deploy.preview.aws_profile was "acme-dev".');
    expect(loadProfile({ dir }).values["project.notes"]).toBeUndefined();
    migrateProfile({ dir });
    expect(parse(read(dir, "profile.local.yaml"))).toEqual({ schema_version: 9 });
  });

  it("writes an upgraded profile through a temporary file, leaving only the profile behind", () => {
    const dir = profileDirWith({ "profile.yaml": fixture("profiles/v1/profile.yaml") });
    migrateProfile({ dir });
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(dir)).toContain("profile.yaml");
  });
});

describe("keys and variable names carry no skill name", () => {
  it("has no key with a segment equal to a skill or agent name", () => {
    const names = new Set(skillNames());
    const clash = Object.keys(FIELDS).filter((k) => k.split(".").some((seg) => names.has(seg) || names.has(seg.replace(/_/g, "-"))));
    expect(clash).toEqual([]);
  });

  it("derives a variable from the key alone", () => {
    expect(envName("source_control.commit.line_cap")).toBe("OB_SOURCE_CONTROL_COMMIT_LINE_CAP");
    expect(envName("source_control.merge.method")).toBe("OB_SOURCE_CONTROL_MERGE_METHOD");
    expect(envName("proof.action_dwell_ms")).toBe("OB_PROOF_ACTION_DWELL_MS");
    expect(envName("audit.slices")).toBe("OB_AUDIT_SLICES");
    expect(envName("project.docs_dir")).toBe("OB_PROJECT_DOCS_DIR");
  });

  it("gives no two settings the same variable", () => {
    const names = Object.keys(FIELDS).map((k) => envName(k));
    expect(names.length).toBe(new Set(names).size);
  });

  it("names a setting's section by its topic", () => {
    expect(sectionOf("deploy.preview.ecr_repo")).toBe("deploy");
    expect(sectionOf("source_control.commit.header_max")).toBe("source_control");
  });
});

describe("the v2 to v3 migration", () => {
  it("writes the long-lived-branch and stats values into source_control.notes and forgets their paths", () => {
    const input: Tree = {
      schema_version: 2,
      source_control: { trunk: "main", notes: "Existing.", long_lived_branch: { branch: "v2" }, stats: { bases: ["main"] } },
      meta: { unconfirmed: ["source_control.long_lived_branch.branch", "source_control.trunk"] },
    };
    const out = MIGRATIONS[2]!(input);
    const flat = flatten(out);
    expect(flat["source_control.long_lived_branch.branch"]).toBeUndefined();
    expect(flat["source_control.stats.bases"]).toBeUndefined();
    expect(flat["source_control.trunk"]).toBe("main");
    expect(flat["source_control.notes"]).toMatch(/^Existing\.\n\nRetired by the version 3 migration.*source_control\.long_lived_branch\.branch was "v2"\. source_control\.stats\.bases was \["main"\]\.$/s);
    expect(flat["meta.unconfirmed"]).toEqual(["source_control.trunk"]);
  });

  it("leaves a profile without those settings unchanged", () => {
    const input: Tree = { schema_version: 2, source_control: { trunk: "main" } };
    expect(MIGRATIONS[2]!(input)).toEqual(input);
  });
});

describe("the v3 to v4 migration", () => {
  it("changes nothing but the version, since it only lets environments.provider be extension", () => {
    const input: Tree = { schema_version: 3, environments: { provider: "pixie-env" }, verification: { cadence: "end" } };
    expect(MIGRATIONS[3]!(input)).toEqual(input);
  });

  it("reads a v3 profile as the current version, and refuses the migrated profile in a plugin that knows only v3", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 3\nenvironments:\n  provider: runbook\n" });
    // Version 6 keeps the retired provider in project.notes; version 7 has no notes, so it goes.
    expect(getNotes([3, 4, 5].reduce((t, v) => MIGRATIONS[v]!(t), parse(read(dir, "profile.yaml")) as Tree))).toContain('environments.provider was "runbook".');
    expect(loadProfile({ dir }).values["project.notes"]).toBeUndefined();
    expect(read(dir, "profile.yaml")).toBe("schema_version: 3\nenvironments:\n  provider: runbook\n");
    expect(migrateProfile({ dir })).toEqual([expect.stringMatching(/from schema v3 to v9$/)]);
    expect(parse(read(dir, "profile.yaml"))).toEqual({ schema_version: 9 });
    expect(() => loadProfile({ dir, currentVersion: 3 })).toThrow(/Upgrade the ouroboros plugin/);
  });
});

describe("the v4 to v5 migration", () => {
  // The settings only the removed proof skill read: its recorder, its clip folder, its GIF and viewport sizes and its selector timeout.
  const RETIRED = ["proof.recorder", "proof.record_cmd", "proof.clip_dir", "proof.gif.fps", "proof.gif.width", "proof.viewport.width", "proof.viewport.height", "proof.selector_timeout_ms"];

  it("retires the recorder's settings from the schema and keeps the ones the clip check reads", () => {
    for (const k of RETIRED) expect(FIELDS[k], k).toBeUndefined();
    expect(RETIRED.filter((k) => !V5_RETIRED.some((r) => k === r || k.startsWith(`${r}.`)))).toEqual([]);
    // Version 7 retires the rest of proof.
    expect(Object.keys(FIELDS).filter((k) => k.startsWith("proof."))).toEqual([]);
  });

  it("writes each value they held into proof.notes, after any text there, and forgets their paths", () => {
    const input: Tree = {
      schema_version: 4,
      proof: { notes: "Existing.", recorder: "project", record_cmd: "pnpm record <scenario> <out>", clip_dir: "~/clips", gif: { fps: 6 }, viewport: { width: 1440 }, selector_timeout_ms: 1000, action_dwell_ms: 2000 },
      meta: { unconfirmed: ["proof.gif.fps", "proof.record_cmd", "proof.action_dwell_ms"] },
    };
    const before = JSON.stringify(input);
    const out = MIGRATIONS[4]!(input);
    const flat = flatten(out);
    for (const k of RETIRED) expect(flat[k], k).toBeUndefined();
    expect(flat["proof.action_dwell_ms"]).toBe(2000);
    expect(flat["proof.notes"]).toMatch(/^Existing\.\n\nRetired by the version 5 migration/);
    for (const said of ['proof.recorder was "project".', 'proof.record_cmd was "pnpm record <scenario> <out>".', 'proof.clip_dir was "~/clips".', "proof.gif.fps was 6.", "proof.viewport.width was 1440.", "proof.selector_timeout_ms was 1000."]) expect(flat["proof.notes"]).toContain(said);
    expect(flat["meta.unconfirmed"]).toEqual(["proof.action_dwell_ms"]);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("leaves a profile without those settings unchanged", () => {
    const input: Tree = { schema_version: 4, proof: { action_dwell_ms: 2000, live: { needs: ["stop-service:relay"] } }, verification: { cadence: "end" } };
    expect(MIGRATIONS[4]!(input)).toEqual(input);
  });

  it("reads a v4 profile that names a recorder as v5, validated, and ob profile migrate writes it without one", () => {
    const text = "schema_version: 4\nproject: { name: shop }\nproof:\n  recorder: project\n  record_cmd: pnpm record\n  min_clip_bytes: 1000\n";
    const dir = profileDirWith({ "profile.yaml": text });
    const p = loadProfile({ dir });
    expect(p.notices).toEqual([expect.stringMatching(/profile.yaml is at schema v4; ob reads it as v9, and ob profile migrate writes it$/)]);
    expect(p.values["project.name"]).toBe("shop");
    const five = MIGRATIONS[4]!(parse(text) as Tree, "shared");
    expect(five.proof).toEqual({ min_clip_bytes: 1000, notes: expect.stringContaining('proof.recorder was "project". proof.record_cmd was "pnpm record".') });
    expect(read(dir, "profile.yaml")).toBe(text);
    expect(migrateProfile({ dir })).toEqual([expect.stringMatching(/from schema v4 to v9$/)]);
    const written = parse(read(dir, "profile.yaml")) as Tree;
    expect(written.schema_version).toBe(9);
    expect(written).not.toHaveProperty("proof");
    expect(() => loadProfile({ dir, currentVersion: 4 })).toThrow(/Upgrade the ouroboros plugin/);
  });

  it("still maps a v1 profile's settings under the removed skill's name, and then retires the recorder's", () => {
    // The version 2 key map keeps the old key names it maps, so a v1 profile still migrates.
    expect(V2_MOVES["skills.z-verification-e2e-proof.recorder"]).toBe("proof.recorder");
    expect(V2_MOVES["skills.z-verification-e2e-proof.action_dwell_ms"]).toBe("proof.action_dwell_ms");
    const text = "schema_version: 1\ncore:\n  project: { name: shop }\nskills:\n  z-verification-e2e-proof:\n    recorder: project\n    action_dwell_ms: 2500\n    gif: { width: 800 }\n";
    const five = flatten([1, 2, 3, 4].reduce((t, v) => MIGRATIONS[v]!(t, "shared"), parse(text) as Tree));
    expect(five["proof.action_dwell_ms"]).toBe(2500);
    expect(five["proof.recorder"]).toBeUndefined();
    expect(five["proof.notes"]).toContain('proof.recorder was "project". proof.gif.width was 800.');
  });
});

describe("the v5 to v6 migration", () => {
  const v6 = MIGRATIONS[5]!;

  it("turns each part into a unit, its access records into checks, and fills empty settings from the project-wide ones", () => {
    const out = v6({
      schema_version: 5,
      source_control: { install: "pnpm install", checks: { lint: "pnpm lint", test: "pnpm test <path>" } },
      parts: {
        api: { title: "the API", paths: ["apps/api/**"], build: "make api", checks: { test: "go test <pkg>" },
          access: { deploy: { system: "fly", tool: "cli:flyctl", proof: "flyctl releases", expect: "v[0-9]+" }, logs: { proof: "logcli query" } } },
        notes: "Two services.",
      },
    });
    expect(out.units).toEqual({
      api: {
        paths: ["apps/api/**"],
        run: { setup: "pnpm install", build: "make api" },
        checks: { test: { command: "go test <pkg>" }, lint: { command: "pnpm lint" } },
        deploy: { check: { call: "flyctl releases", expect: "v[0-9]+" } },
        observe: { logs: { check: { call: "logcli query" } } },
      },
      notes: "Two services.",
    });
    expect(out).not.toHaveProperty("parts");
    expect(out).not.toHaveProperty("access");
    expect(getNotes(out)).toContain('parts.api.title was "the API".');
    expect(getNotes(out)).toContain('parts.api.access.deploy.tool was "cli:flyctl".');
    expect(getNotes(out)).not.toContain("go test <pkg>");
  });

  it("makes one unit named after the project, holding every path, when there are no parts", () => {
    const out = v6({ schema_version: 5, project: { name: "Shop App" }, source_control: { build_command: "make", checks: { test: "make test" } } });
    expect(out.units).toEqual({ "shop-app": { paths: ["**"], run: { build: "make" }, checks: { test: { command: "make test" } } } });
  });

  it("makes GitHub issues the built-in ticket adapter, the documents access the docs check, and keeps every other retired value with its path", () => {
    const out = v6({
      schema_version: 5,
      tracker: { kind: "github", prefixes: ["GH"] },
      access: { documents: { proof: "Artifact {}", expect: "ok" } },
      environments: { provider: "pixie-env", notes: "Uses envd." },
      communication: { audience: "technical", slack: { team_channel: "#eng" } },
    });
    expect(out.tickets).toEqual({ adapter: "builtin:github" });
    expect(out.docs).toEqual({ check: { call: "Artifact {}", expect: "ok" } });
    expect(out.communication).toEqual({ audience: "technical" });
    expect(getNotes(out)).toContain('tracker.prefixes was ["GH"].');
    expect(getNotes(out)).toContain('environments.provider was "pixie-env".');
    expect(getNotes(out)).toContain("environments.notes: Uses envd.");
    expect(getNotes(out)).toContain('communication.slack.team_channel was "#eng".');
    expect(getNotes(out)).not.toContain("tracker.kind");
  });

  it("carries meta.unconfirmed along each move and forgets the retired paths", () => {
    const out = v6({
      schema_version: 5,
      parts: { web: { title: "web", paths: ["web/**"], checks: { lint: "eslint" } } },
      tracker: { kind: "linear" },
      meta: { unconfirmed: ["parts.web.checks.lint", "tracker.kind", "source_control.trunk"] },
    });
    expect((out.meta as Tree).unconfirmed).toEqual(["units.web.checks.lint.command", "source_control.trunk"]);
    expect(out).not.toHaveProperty("tickets");
    expect(getNotes(out)).toContain('tracker.kind was "linear".');
  });

  it("validates the v6 fixture and reads the v5 fixture as it", () => {
    const six = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v6/profile.yaml") }) });
    expect(six.values["units"]).toEqual({ shop: { paths: ["**"] } });
    const five = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v5/profile.yaml") }) });
    expect(five.values["units"]).toEqual(six.values["units"]);
    expect([...five.unconfirmed]).toEqual([...six.unconfirmed]);
  });
});

describe("the v6 to v7 migration", () => {
  const v7 = MIGRATIONS[6]!;

  it("clears every field no kept skill reads from the shared part, every notes field, leftovers under a cleared topic, and the copies of shared answers", () => {
    const before: Tree = {
      schema_version: 6,
      project: { name: "shop", surfaces_dir: "docs/surfaces", docs_dir: "docs", notes: "gone" },
      product: { interfaces: ["web"], notes: "gone" },
      source_control: { trunk: "main", protected_branches: ["main"], ticket: { pattern: "^GH-[0-9]+", source: "log" }, checks: { lint: "make lint", format: "x" }, notes: "gone too" },
      tracker: { upload: { request: "x" } },
      communication: { audience: "technical", glossary: { a: "b" }, reader_model: "opus" },
      units: { web: { paths: ["web/**"] }, notes: "gone" },
      verification: { cadence: "end" },
      meta: { unconfirmed: ["product.interfaces", "source_control.trunk"], detected: ["checks", "default-branch"], pending: { "source_control.trunk": { value: "dev" } } },
    };
    const input = JSON.stringify(before);
    expect(v7(before, "shared")).toEqual({
      schema_version: 6,
      project: { name: "shop" },
      source_control: { trunk: "main" },
      units: { web: { paths: ["web/**"] } },
      meta: { unconfirmed: ["source_control.trunk"], detected: ["default-branch"] },
    });
    expect(JSON.stringify(before)).toBe(input);
  });

  it("keeps only the reader's six settings in the personal part", () => {
    const local: Tree = {
      schema_version: 5,
      identity: { github_login: "octo" },
      source_control: { trunk: "mine" },
      communication: { reader: "an engineer", reader_words: { envd: "the environment service" }, reader_model: "opus", audience: "technical" },
      meta: { pending: { "units": { value: {} } } },
    };
    expect(v7(local, "personal")).toEqual({ schema_version: 5, communication: { reader: "an engineer", reader_words: { envd: "the environment service" }, reader_model: "opus" } });
  });

  it("names in its lists only what the v7 schema lacks", () => {
    for (const k of V7_RETIRED) expect(FIELDS[k], k).toBeUndefined();
    for (const k of V7_PERSONAL) expect(FIELDS[k]?.personal, k).toBe(true);
  });

  it("reads the v6 fixture as the v7 fixture", () => {
    const six = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v6/profile.yaml") }) });
    const seven = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v7/profile.yaml") }) });
    expect(six.values).toEqual(seven.values);
    expect([...six.unconfirmed]).toEqual([...seven.unconfirmed]);
  });
});

describe("the v7 to v8 migration", () => {
  const v8 = MIGRATIONS[7]!;

  it("deletes each unit's checks and the unconfirmed entries under them, and leaves everything else as it was", () => {
    const before: Tree = {
      schema_version: 7,
      project: { name: "shop" },
      source_control: { trunk: "main" },
      units: {
        api: { paths: ["api/**"], run: { launch: "make run" }, checks: { test: { command: "go test ./...", targeted: "go test <path>" } }, deploy: { check: { call: "curl x", expect: "v1" } } },
        web: { paths: ["web/**"], checks: { lint: { command: "eslint ." } } },
      },
      meta: { unconfirmed: ["units.api.checks.test.command", "units.api.run.launch"] },
    };
    const input = JSON.stringify(before);
    expect(v8(before, "shared")).toEqual({
      schema_version: 7,
      project: { name: "shop" },
      source_control: { trunk: "main" },
      units: {
        api: { paths: ["api/**"], run: { launch: "make run" }, deploy: { check: { call: "curl x", expect: "v1" } } },
        web: { paths: ["web/**"] },
      },
      meta: { unconfirmed: ["units.api.run.launch"] },
    });
    expect(JSON.stringify(before)).toBe(input);
  });

  it("removes meta.unconfirmed when every entry was under a unit's checks, and leaves the personal part alone", () => {
    const out = v8({ schema_version: 7, units: { api: { paths: ["**"], checks: { test: { command: "x" } } } }, meta: { unconfirmed: ["units.api.checks.test.command"] } }, "shared");
    expect(out).toEqual({ schema_version: 7, units: { api: { paths: ["**"] } } });
    const local: Tree = { schema_version: 7, communication: { reader: "an engineer" } };
    expect(v8(local, "personal")).toEqual(local);
  });

  it("migrates a v7 profile on disk, as ob profile migrate writes it", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 7\nunits:\n  api:\n    paths: ['api/**']\n    run: { launch: make run }\n    checks:\n      test: { command: go test ./... }\nmeta:\n  unconfirmed: [units.api.checks.test.command, units.api.run.launch]\n" });
    const p = loadProfile({ dir });
    expect(p.values["units"]).toEqual({ api: { paths: ["api/**"], run: { launch: "make run" } } });
    expect([...p.unconfirmed]).toEqual(["units.api.run.launch"]);
    expect(migrateProfile({ dir })).toEqual([expect.stringMatching(/from schema v7 to v9$/)]);
    expect(parse(read(dir, "profile.yaml"))).toEqual({ schema_version: 9, units: { api: { paths: ["api/**"], run: { launch: "make run" } } }, meta: { unconfirmed: ["units.api.run.launch"] } });
  });

  it("reads the v7 fixture as the v8 fixture", () => {
    const seven = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v7/profile.yaml") }) });
    const eight = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v8/profile.yaml") }) });
    expect(seven.values).toEqual(eight.values);
    expect(seven.values["units"]).toEqual({ shop: { paths: ["**"] } });
    expect([...seven.unconfirmed]).toEqual([]);
    expect(eight.notices).toEqual([expect.stringMatching(/schema v8; ob reads it as v9/)]);
  });
});

describe("the v8 to v9 migration", () => {
  const v9 = MIGRATIONS[8]!;

  it("drops the queue's heavy commands and the unconfirmed entries under them, and leaves everything else as it was", () => {
    const before: Tree = {
      schema_version: 8,
      source_control: { trunk: "main" },
      units: { api: { paths: ["api/**"] } },
      queue: { commands: ["^pnpm test\\b"] },
      meta: { unconfirmed: ["queue.commands", "units.api.paths"] },
    };
    const input = JSON.stringify(before);
    expect(v9(before, "shared")).toEqual({ schema_version: 8, source_control: { trunk: "main" }, units: { api: { paths: ["api/**"] } }, meta: { unconfirmed: ["units.api.paths"] } });
    expect(JSON.stringify(before)).toBe(input);
    const local: Tree = { schema_version: 8, communication: { reader: "an engineer" } };
    expect(v9(local, "personal")).toEqual(local);
  });

  it("migrates a v8 profile on disk, as ob profile migrate writes it", () => {
    const dir = profileDirWith({ "profile.yaml": "schema_version: 8\nunits:\n  api:\n    paths: ['api/**']\nqueue:\n  commands: ['^make test']\n" });
    expect(loadProfile({ dir }).values["queue.commands"]).toBeUndefined();
    expect(migrateProfile({ dir })).toEqual([expect.stringMatching(/from schema v8 to v9$/)]);
    expect(parse(read(dir, "profile.yaml"))).toEqual({ schema_version: 9, units: { api: { paths: ["api/**"] } } });
  });

  it("reads the v8 fixture as the v9 fixture", () => {
    const eight = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v8/profile.yaml") }) });
    const nine = loadProfile({ dir: profileDirWith({ "profile.yaml": fixture("profiles/v9/profile.yaml") }) });
    expect(eight.values).toEqual(nine.values);
    expect(nine.notices).toEqual([]);
  });
});

function getNotes(t: Tree): string {
  return String(((t.project as Tree | undefined)?.notes) ?? "");
}
