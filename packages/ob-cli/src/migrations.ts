/**
 * Profile migrations, keyed by the version they upgrade from: MIGRATIONS[1] turns a v1 profile into
 * v2, MIGRATIONS[2] turns v2 into v3, MIGRATIONS[3] turns v3 into v4, MIGRATIONS[4] turns v4
 * into v5, MIGRATIONS[5] turns v5 into v6, and MIGRATIONS[6] turns v6 into v7. Each one takes a parsed
 * profile file, and which part of the profile it is (the shared profile.yaml or the personal
 * profile.local.yaml), and returns the upgraded tree. loadProfile runs them
 * in order, in memory, on every read of an older profile, and `ob profile migrate` writes the result,
 * so skills only ever see the current shape. A key map keeps every old key name it maps, the names of
 * removed skills among them, so a profile of any version still migrates.
 */
import type { Tree } from "./profile.js";

/** Which file a migration reads: the shared profile.yaml or the personal profile.local.yaml. */
export type ProfilePart = "shared" | "personal";
export type Migration = (profile: Tree, part?: ProfilePart) => Tree; // the shared part when not named

const isTree = (v: unknown): v is Tree => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads a dotted path, treating each segment as one level of the tree. */
function getPath(tree: Tree, path: string): unknown {
  let node: unknown = tree;
  for (const part of path.split(".")) {
    if (!isTree(node)) return undefined;
    node = node[part];
  }
  return node;
}

function setPath(tree: Tree, path: string, value: unknown): void {
  const parts = path.split(".");
  let node = tree;
  for (const part of parts.slice(0, -1)) {
    if (!isTree(node[part])) node[part] = {};
    node = node[part] as Tree;
  }
  node[parts.at(-1)!] = value;
}

/** Deletes a dotted path, then prunes the mappings it leaves empty. */
function deletePath(tree: Tree, path: string): void {
  const parts = path.split(".");
  const trail: Tree[] = [tree];
  for (const part of parts.slice(0, -1)) {
    const next = trail.at(-1)![part];
    if (!isTree(next)) return;
    trail.push(next);
  }
  delete trail.at(-1)![parts.at(-1)!];
  for (let i = trail.length - 1; i > 0; i--) {
    if (Object.keys(trail[i]!).length) break;
    delete trail[i - 1]![parts[i - 1]!];
  }
}

/** Every leaf under a subtree, as [path relative to it, value]. */
function leaves(tree: unknown, prefix = ""): [string, unknown][] {
  if (!isTree(tree)) return prefix ? [[prefix, tree]] : [];
  return Object.entries(tree).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k));
}

/**
 * v1 path -> v2 path for every setting that lived under a skill's name. A `.notes` entry is joined
 * onto its destination's notes, in the order listed, instead of replacing them.
 */
export const V2_MOVES: Record<string, string> = {
  "skills.fix.reporter_fixtures": "bugfix.reporter_fixtures",
  "skills.z-source-control-create-pr.branch_form": "source_control.branch_form",
  "skills.z-source-control-create-pr.commit.types": "source_control.commit.types",
  "skills.z-source-control-create-pr.commit.header_max": "source_control.commit.header_max",
  "skills.z-source-control-create-pr.commit.line_cap": "source_control.commit.line_cap",
  "skills.z-source-control-create-pr.commit.scope_rule": "source_control.commit.scope_rule",
  "skills.z-source-control-create-pr.commit.trailers": "source_control.commit.trailers",
  "skills.z-source-control-create-pr.reviewer_teams.frontend": "source_control.reviewer_teams.frontend",
  "skills.z-source-control-create-pr.reviewer_teams.backend": "source_control.reviewer_teams.backend",
  "skills.z-source-control-create-pr.frontend_paths": "source_control.frontend_paths",
  "skills.z-source-control-land.review_channel.id": "source_control.review_request.review_channel.id",
  "skills.z-source-control-land.review_channel.name": "source_control.review_request.review_channel.name",
  "skills.z-source-control-land.ownership.doc": "source_control.review_request.ownership.doc",
  "skills.z-source-control-land.ownership.ref": "source_control.review_request.ownership.ref",
  "skills.z-source-control-land.reviewer_map": "source_control.review_request.reviewer_map",
  "skills.z-source-control-land.reviewer_fallback": "source_control.review_request.reviewer_fallback",
  "skills.z-source-control-land.max_reviewers": "source_control.review_request.max_reviewers",
  "skills.z-source-control-land.approval_reactions": "source_control.review_request.approval_reactions",
  "skills.z-source-control-land.bot_logins": "source_control.review_request.bot_logins",
  "skills.z-source-control-land.gating_bots": "source_control.review_request.gating_bots",
  "skills.z-source-control-land.merge_method": "source_control.merge.method",
  "skills.z-source-control-land.head_branch_deleted_on_merge": "source_control.merge.head_branch_deleted_on_merge",
  "skills.z-source-control-land.known_flakes": "source_control.merge.known_flakes",
  "skills.z-source-control-land.gh_poll_seconds": "source_control.merge.gh_poll_seconds",
  "skills.z-source-control-land.slack_poll_seconds": "source_control.merge.slack_poll_seconds",
  "skills.z-source-control-land.max_flake_reruns": "source_control.merge.max_flake_reruns",
  "skills.z-source-control-land.nudge_after_hours": "source_control.merge.nudge_after_hours",
  "skills.z-source-control-long-lived-branch.branch": "source_control.long_lived_branch.branch",
  "skills.z-source-control-long-lived-branch.trailer_key": "source_control.long_lived_branch.trailer_key",
  "skills.z-source-control-long-lived-branch.tooling_paths": "source_control.long_lived_branch.tooling_paths",
  "skills.z-source-control-long-lived-branch.shared_paths": "source_control.long_lived_branch.shared_paths",
  "skills.z-source-control-long-lived-branch.remote": "source_control.long_lived_branch.remote",
  "skills.z-source-control-long-lived-branch.lock_prefix": "source_control.long_lived_branch.lock_prefix",
  "skills.z-source-control-long-lived-branch.ci_check_cmd": "source_control.long_lived_branch.ci_check_cmd",
  "skills.z-source-control-long-lived-branch.carve.allowed_authors": "source_control.long_lived_branch.carve.allowed_authors",
  "skills.z-source-control-long-lived-branch.carve.subject_pattern": "source_control.long_lived_branch.carve.subject_pattern",
  "skills.z-development-system-design.docs": "design.docs",
  "skills.z-development-system-design.review_models": "design.review_models",
  "skills.z-source-control-stats.bases": "source_control.stats.bases",
  "skills.z-source-control-stats.extra_datagen_re": "source_control.stats.extra_datagen_re",
  "skills.z-verification-code-review.structure_doc": "code_review.structure_doc",
  "skills.z-verification-code-review.sections.backend": "code_review.sections.backend",
  "skills.z-verification-code-review.sections.backend_exclude": "code_review.sections.backend_exclude",
  "skills.z-verification-code-review.sections.database": "code_review.sections.database",
  "skills.z-verification-code-review.sections.frontend": "code_review.sections.frontend",
  "skills.z-verification-code-review.sections.testing": "code_review.sections.testing",
  "skills.z-verification-code-review.rule_docs.readability": "code_review.rule_docs.readability",
  "skills.z-verification-code-review.rule_docs.casing": "code_review.rule_docs.casing",
  "skills.z-verification-code-review.rule_docs.barrel_files": "code_review.rule_docs.barrel_files",
  "skills.z-verification-code-review.db.codegen_config": "code_review.db.codegen_config",
  "skills.z-verification-code-review.db.query_tool": "code_review.db.query_tool",
  "skills.z-verification-code-review.helpers.env_boolean": "code_review.helpers.env_boolean",
  "skills.z-verification-code-review.helpers.query_boolean": "code_review.helpers.query_boolean",
  "skills.z-devops-deploy.shared_env.name": "deploy.shared_env.name",
  "skills.z-devops-deploy.shared_env.url": "deploy.shared_env.url",
  "skills.z-devops-deploy.shared_env.runbook": "deploy.shared_env.runbook",
  "skills.z-devops-deploy.shared_env.version_check": "deploy.shared_env.version_check",
  "skills.z-devops-deploy.remote": "deploy.remote",
  "skills.z-devops-deploy.preview.api_enabled": "deploy.preview.api_enabled",
  "skills.z-devops-deploy.preview.api_irrelevant_paths": "deploy.preview.api_irrelevant_paths",
  "skills.z-devops-deploy.preview.pointer_branch": "deploy.preview.pointer_branch",
  "skills.z-devops-deploy.preview.build_tag_glob": "deploy.preview.build_tag_glob",
  "skills.z-devops-deploy.preview.ecr_repo": "deploy.preview.ecr_repo",
  "skills.z-devops-deploy.preview.aws_profile": "deploy.preview.aws_profile",
  "skills.z-devops-deploy.preview.aws_region": "deploy.preview.aws_region",
  "skills.z-devops-deploy.preview.dispatch_repo": "deploy.preview.dispatch_repo",
  "skills.z-devops-deploy.preview.dispatch_workflow": "deploy.preview.dispatch_workflow",
  "skills.z-devops-deploy.preview.dispatch_stack": "deploy.preview.dispatch_stack",
  "skills.z-devops-deploy.preview.ecs_cluster": "deploy.preview.ecs_cluster",
  "skills.z-devops-deploy.preview.ecs_service": "deploy.preview.ecs_service",
  "skills.z-devops-deploy.preview.health_url": "deploy.preview.health_url",
  "skills.z-devops-deploy.preview.migration_dirs": "deploy.preview.migration_dirs",
  "skills.z-devops-deploy.preview.schema_ref_cmd": "deploy.preview.schema_ref_cmd",
  "skills.z-devops-deploy.preview.web_enabled": "deploy.preview.web_enabled",
  "skills.z-devops-deploy.preview.vercel_scope": "deploy.preview.vercel_scope",
  "skills.z-devops-deploy.preview.vercel_org_id": "deploy.preview.vercel_org_id",
  "skills.z-devops-deploy.preview.vercel_project_id": "deploy.preview.vercel_project_id",
  "skills.z-devops-deploy.preview.web_public_env_file": "deploy.preview.web_public_env_file",
  "skills.z-devops-deploy.preview.web_required_https_vars": "deploy.preview.web_required_https_vars",
  "skills.z-devops-deploy.preview.web_commit_var": "deploy.preview.web_commit_var",
  "skills.z-devops-deploy.preview.web_post_hook": "deploy.preview.web_post_hook",
  "skills.z-devops-deploy.preview.watch_timeout_secs": "deploy.preview.watch_timeout_secs",
  "skills.z-verification-e2e-proof.recorder": "proof.recorder",
  "skills.z-verification-e2e-proof.record_cmd": "proof.record_cmd",
  "skills.z-verification-e2e-proof.viewport.width": "proof.viewport.width",
  "skills.z-verification-e2e-proof.viewport.height": "proof.viewport.height",
  "skills.z-verification-e2e-proof.gif.fps": "proof.gif.fps",
  "skills.z-verification-e2e-proof.gif.width": "proof.gif.width",
  "skills.z-verification-e2e-proof.action_dwell_ms": "proof.action_dwell_ms",
  "skills.z-verification-e2e-proof.max_action_dwell_ms": "proof.max_action_dwell_ms",
  "skills.z-verification-e2e-proof.min_clip_bytes": "proof.min_clip_bytes",
  "skills.z-verification-e2e-proof.endframe_seconds": "proof.endframe_seconds",
  "skills.z-verification-e2e-proof.selector_timeout_ms": "proof.selector_timeout_ms",
  "skills.z-development-agent-edd.datasets.platform": "agent_evals.datasets.platform",
  "skills.z-development-agent-edd.datasets.pull_cmd": "agent_evals.datasets.pull_cmd",
  "skills.z-development-agent-edd.datasets.draft_dir": "agent_evals.datasets.draft_dir",
  "skills.z-development-agent-edd.datasets.sync_cmd": "agent_evals.datasets.sync_cmd",
  "skills.z-development-agent-edd.run.turn_cmd": "agent_evals.run.turn_cmd",
  "skills.z-development-agent-edd.run.sabotage_flag": "agent_evals.run.sabotage_flag",
  "skills.z-development-agent-edd.run.gate_cmd": "agent_evals.run.gate_cmd",
  "skills.z-development-agent-edd.run.suite_cmd": "agent_evals.run.suite_cmd",
  "skills.z-development-agent-edd.run.targeted_cmd": "agent_evals.run.targeted_cmd",
  "skills.z-development-agent-edd.run.full_suite_cmd": "agent_evals.run.full_suite_cmd",
  "skills.z-development-agent-edd.prompt.override_env_var": "agent_evals.prompt.override_env_var",
  "skills.z-development-agent-edd.prompt.opt_profile": "agent_evals.prompt.opt_profile",
  "skills.z-development-agent-edd.prompt.hand_tuning_attempts": "agent_evals.prompt.hand_tuning_attempts",
  "skills.z-development-agent-edd.prompt.promote_howto": "agent_evals.prompt.promote_howto",
  "skills.z-development-agent-edd.loop.green_runs": "agent_evals.loop.green_runs",
  "skills.z-development-agent-edd.loop.red_inventory_howto": "agent_evals.loop.red_inventory_howto",
  "skills.z-verification-product-audit.out_of_scope": "audit.out_of_scope",
  "skills.z-verification-product-audit.security_rules": "audit.security_rules",
  "skills.z-verification-product-audit.slices": "audit.slices",
  "skills.z-verification-product-audit.sweep.settle_ms": "audit.sweep.settle_ms",
  "skills.z-verification-product-audit.sweep.step_ms": "audit.sweep.step_ms",
  "skills.z-verification-product-audit.sweep.eval_timeout_ms": "audit.sweep.eval_timeout_ms",
  "skills.z-verification-product-audit.sweep.max_attempts": "audit.sweep.max_attempts",
  "skills.z-verification-product-audit.chromium_path": "audit.chromium_path",
  "skills.z-verification-clean-claude-env.token_file": "machine.test_token_file",
  "skills.fix.notes": "bugfix.notes",
  "skills.z-source-control-create-pr.notes": "source_control.notes",
  "skills.z-source-control-land.notes": "source_control.notes",
  "skills.z-source-control-long-lived-branch.notes": "source_control.notes",
  "skills.z-development-system-design.notes": "design.notes",
  "skills.z-source-control-stats.notes": "source_control.notes",
  "skills.z-verification-code-review.notes": "code_review.notes",
  "skills.z-devops-deploy.notes": "deploy.notes",
  "skills.z-verification-e2e-proof.notes": "proof.notes",
  "skills.z-development-agent-edd.notes": "agent_evals.notes",
  "skills.z-verification-product-audit.notes": "audit.notes",
  "skills.z-verification-clean-claude-env.notes": "machine.notes",
};

/**
 * v1 -> v2: the `core` wrapper is gone, so every section under it moves to the top level
 * (`core.source_control` becomes `source_control`), and every setting under `skills.<skill>` moves
 * to the topic it configures. Notes are joined with a blank line, after any text the destination
 * already holds. A value no rule places is written, with its old path, to the end of
 * source_control.notes, so nothing disappears silently. meta.unconfirmed follows each move and
 * forgets a path it cannot place.
 */
function v1ToV2(profile: Tree): Tree {
  const out = structuredClone(profile);
  const core = out.core;
  if (isTree(core)) {
    delete out.core;
    for (const [topic, value] of Object.entries(core)) out[topic] = value;
  }
  const moved = new Map<string, string>();
  for (const [from, to] of Object.entries(V2_MOVES)) {
    const value = getPath(out, from);
    if (value === undefined) continue;
    if (from.endsWith(".notes")) {
      const prior = getPath(out, to);
      setPath(out, to, typeof prior === "string" && prior ? `${prior}\n\n${String(value)}` : value);
    } else setPath(out, to, value);
    deletePath(out, from);
    moved.set(from, to);
  }
  const left = leaves(out.skills).map(([rel, value]) => `skills.${rel} was ${JSON.stringify(value)}.`);
  delete out.skills;
  if (left.length) {
    const prior = getPath(out, "source_control.notes");
    const note = `Unplaced by the version 2 migration: ${left.join(" ")}`;
    setPath(out, "source_control.notes", typeof prior === "string" && prior ? `${prior}\n\n${note}` : note);
  }
  const unconfirmed = getPath(out, "meta.unconfirmed");
  if (Array.isArray(unconfirmed)) {
    const kept = unconfirmed
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.replace(/^core\./, ""))
      .map((p) => moved.get(p) ?? p)
      .filter((p) => !p.startsWith("skills."));
    setPath(out, "meta.unconfirmed", [...new Set(kept)]);
  }
  return out;
}

/** Settings version 3 retires, with their skills: ouroboros no longer manages long-lived branches or reports line counts. */
export const V3_RETIRED = ["source_control.long_lived_branch", "source_control.stats"];

/**
 * Version 2 to 3: removes the long-lived-branch and stats settings. Any value they held is written,
 * with its path, to the end of source_control.notes, and meta.unconfirmed forgets their paths.
 */
function v2ToV3(profile: Tree): Tree {
  const out = structuredClone(profile);
  const left: string[] = [];
  for (const prefix of V3_RETIRED) {
    const value = getPath(out, prefix);
    if (value === undefined) continue;
    left.push(...leaves(value).map(([rel, v]) => `${prefix}.${rel} was ${JSON.stringify(v)}.`));
    deletePath(out, prefix);
  }
  if (left.length) {
    const prior = getPath(out, "source_control.notes");
    const note = `Retired by the version 3 migration, because ouroboros no longer manages long-lived branches or reports line counts: ${left.join(" ")}`;
    setPath(out, "source_control.notes", typeof prior === "string" && prior ? `${prior}\n\n${note}` : note);
  }
  const unconfirmed = getPath(out, "meta.unconfirmed");
  if (Array.isArray(unconfirmed)) setPath(out, "meta.unconfirmed", unconfirmed.filter((p) => !(typeof p === "string" && V3_RETIRED.some((r) => p.startsWith(`${r}.`)))));
  return out;
}

/**
 * v3 -> v4: `environments.provider` gains the value `extension`. No value moves, so the profile is
 * unchanged; the raised version makes a plugin older than this one refuse the profile and say to
 * update, rather than fail its validation on the new value.
 */
const v3ToV4: Migration = (profile) => profile;

/**
 * Settings version 5 retires with the proof skill that alone read them: its recorder and the
 * recorder's command, the folder it kept clips in, the sizes of its GIFs and of its recordings, and
 * its selector timeout. A case's clip is recorded by the browser runner and kept in its run's folder.
 */
export const V5_RETIRED = ["proof.recorder", "proof.record_cmd", "proof.clip_dir", "proof.gif", "proof.viewport", "proof.selector_timeout_ms"];

/**
 * v4 -> v5: removes the settings of V5_RETIRED. Any value they held is written, with its path, to
 * the end of proof.notes, and meta.unconfirmed forgets their paths.
 */
function v4ToV5(profile: Tree): Tree {
  const out = structuredClone(profile);
  const left: string[] = [];
  for (const path of V5_RETIRED) {
    const value = getPath(out, path);
    if (value === undefined) continue;
    left.push(...(isTree(value) ? leaves(value).map(([rel, v]) => `${path}.${rel} was ${JSON.stringify(v)}.`) : [`${path} was ${JSON.stringify(value)}.`]));
    deletePath(out, path);
  }
  if (left.length) {
    const prior = getPath(out, "proof.notes");
    const note = `Retired by the version 5 migration, because a change is proven by the runs of its cases and ob no longer carries a recorder of its own: ${left.join(" ")}`;
    setPath(out, "proof.notes", typeof prior === "string" && prior ? `${prior}\n\n${note}` : note);
  }
  const unconfirmed = getPath(out, "meta.unconfirmed");
  if (Array.isArray(unconfirmed)) setPath(out, "meta.unconfirmed", unconfirmed.filter((p) => !(typeof p === "string" && V5_RETIRED.some((r) => p === r || p.startsWith(`${r}.`)))));
  return out;
}

/**
 * What version 6 retires: everything the per-unit and project-wide settings of `/ob:hello`'s earlier design held
 * that units, their checks, the ticket adapter and the docs and source-control checks replace or drop
 * (docs/ob-hello/redesign-gaps.md, D1 to D10). Each entry retires its whole subtree.
 */
export const V6_RETIRED = [
  "parts", "access", "environments", "observability", "deploy", "onboarding",
  "tracker.kind", "tracker.issue_url", "tracker.prefixes",
  "source_control.install", "source_control.build_command",
  "source_control.checks.lint", "source_control.checks.typecheck", "source_control.checks.format_check",
  "source_control.checks.test", "source_control.checks.sample",
  "source_control.review_request.review_channel", "source_control.review_request.approval_reactions",
  "source_control.merge.slack_poll_seconds",
  "communication.slack", "communication.documents.share",
  "proof.live.slack_workspace", "identity.slack_user_id", "machine.local_stack", "machine.cloud_place",
];

/** A version 5 part's or project-wide setting, by its path inside a part, and where it goes inside a unit. */
const V6_UNIT_MOVES: Record<string, string> = {
  paths: "paths", install: "run.setup", build: "run.build",
  "checks.lint": "checks.lint.command", "checks.typecheck": "checks.typecheck.command",
  "checks.format_check": "checks.format_check.command", "checks.test": "checks.test.command",
  "access.deploy.proof": "deploy.check.call", "access.deploy.expect": "deploy.check.expect",
  ...Object.fromEntries(["logs", "traces", "metrics", "flags"].flatMap((k) => [
    [`access.${k}.proof`, `observe.${k}.check.call`], [`access.${k}.expect`, `observe.${k}.check.expect`]])),
};

/** The project-wide version 5 setting a part's empty setting fell back to, by its path inside a part. */
const V5_FALLBACK: Record<string, string> = {
  install: "source_control.install", build: "source_control.build_command",
  "checks.lint": "source_control.checks.lint", "checks.typecheck": "source_control.checks.typecheck",
  "checks.format_check": "source_control.checks.format_check", "checks.test": "source_control.checks.test",
  ...Object.fromEntries(["deploy", "logs", "traces", "metrics", "flags"].flatMap((k) => [
    [`access.${k}.proof`, `access.${k}.proof`], [`access.${k}.expect`, `access.${k}.expect`]])),
};

/**
 * v5 -> v6: parts become units, the project-wide settings a part fell back to fill each unit's empty settings
 * (or, with no parts, one unit named after the project that holds every path), access records become checks
 * (a call and the pattern its output must match), a GitHub tracker becomes the built-in ticket adapter, and the
 * documents access becomes the docs check. Every other value under V6_RETIRED is written, with its path, to the
 * end of project.notes; a retired topic's notes join project.notes too, and parts.notes becomes units.notes.
 * meta.unconfirmed follows each move and forgets the rest.
 */
function v5ToV6(profile: Tree): Tree {
  const out = structuredClone(profile);
  const moved = new Map<string, string>();
  const parts = isTree(out.parts) ? out.parts : {};
  const { notes: partsNotes, ...named } = parts;
  const units: Tree = {};
  const fill = (name: string, read: (leaf: string) => unknown, from: (leaf: string) => string) => {
    for (const [leaf, to] of Object.entries(V6_UNIT_MOVES)) {
      const value = read(leaf);
      if (value === undefined || getPath(units, `${name}.${to}`) !== undefined) continue;
      setPath(units, `${name}.${to}`, value);
      moved.set(from(leaf), `units.${name}.${to}`);
    }
  };
  for (const [name, part] of Object.entries(named)) {
    if (!isTree(part)) continue;
    fill(name, (leaf) => getPath(part, leaf), (leaf) => `parts.${name}.${leaf}`);
    fill(name, (leaf) => (leaf in V5_FALLBACK ? getPath(out, V5_FALLBACK[leaf]!) : undefined), (leaf) => V5_FALLBACK[leaf]!);
  }
  if (!Object.keys(named).length) {
    const project = String(getPath(out, "project.name") ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    const name = project && project !== "notes" ? project : "project";
    const read = (leaf: string) => (leaf in V5_FALLBACK ? getPath(out, V5_FALLBACK[leaf]!) : undefined);
    if (Object.keys(V5_FALLBACK).some((leaf) => read(leaf) !== undefined)) {
      setPath(units, `${name}.paths`, ["**"]);
      fill(name, read, (leaf) => V5_FALLBACK[leaf]!);
    }
  }
  if (getPath(out, "tracker.kind") === "github") { setPath(out, "tickets.adapter", "builtin:github"); moved.set("tracker.kind", "tickets.adapter"); }
  for (const [from, to] of [["access.documents.proof", "docs.check.call"], ["access.documents.expect", "docs.check.expect"]] as const) {
    const value = getPath(out, from);
    if (value !== undefined) { setPath(out, to, value); moved.set(from, to); }
  }
  const lines: string[] = [];
  for (const path of V6_RETIRED) {
    const value = getPath(out, path);
    if (value === undefined) continue;
    for (const [rel, leaf] of isTree(value) ? leaves(value) : [["", value] as [string, unknown]]) {
      const full = rel ? `${path}.${rel}` : path;
      if (path === "parts" && rel === "notes") continue;
      if (full.endsWith(".notes") && full.split(".").length === 2) lines.push(`${full}: ${String(leaf)}`);
      else if (!moved.has(full)) lines.push(`${full} was ${JSON.stringify(leaf)}.`);
    }
    deletePath(out, path);
  }
  if (Object.keys(units).length) out.units = { ...(isTree(out.units) ? out.units : {}), ...units };
  if (partsNotes !== undefined) setPath(out, "units.notes", partsNotes);
  if (lines.length) {
    const prior = getPath(out, "project.notes");
    const note = `Retired by the version 6 schema (units, checks and the ticket adapter): ${lines.join(" ")}`;
    setPath(out, "project.notes", typeof prior === "string" && prior ? `${prior}\n\n${note}` : note);
  }
  const unconfirmed = getPath(out, "meta.unconfirmed");
  if (Array.isArray(unconfirmed)) {
    const retired = (p: string) => V6_RETIRED.some((r) => p === r || p.startsWith(`${r}.`));
    const kept = unconfirmed.filter((p): p is string => typeof p === "string").map((p) => moved.get(p) ?? p).filter((p) => !retired(p));
    setPath(out, "meta.unconfirmed", [...new Set(kept)]);
  }
  const pending = getPath(out, "meta.pending");
  if (isTree(pending)) for (const field of Object.keys(pending)) if (V6_RETIRED.some((r) => field === r || field.startsWith(`${r}.`))) delete pending[field];
  return out;
}

/**
 * v6 to v7: the cut to /ob:build, /ob:hello and the confirmation step (GH-980). Every field
 * no kept skill reads is cleared, the topic notes of the topics that went with them too. The shared
 * part holds the shared fields and meta.unconfirmed and meta.detected; the personal part holds only
 * the reader's six fields, so a copy of a shared answer (meta.pending) or a shared field set there
 * goes, and communication.reader_model, now personal, leaves the shared part.
 */
export const V7_RETIRED = [
  "project.surfaces_dir", "product.interfaces", "product.prototype.source_glob", "product.prototype.boot",
  "product.prototype.url", "product.prd", "product.changelog", "product.out_of_scope",
  "source_control.protected_branches", "source_control.ticket.source", "source_control.checks.format",
  "source_control.checks.heavy_suites", "source_control.checks.hook_files",
  "source_control.checks.package_from_path", "source_control.branch_form", "source_control.commit.types",
  "source_control.commit.header_max", "source_control.commit.line_cap", "source_control.commit.scope_rule",
  "source_control.commit.trailers", "source_control.reviewer_teams.frontend",
  "source_control.reviewer_teams.backend", "source_control.frontend_paths",
  "source_control.review_request.ownership.doc", "source_control.review_request.ownership.ref",
  "source_control.review_request.reviewer_map", "source_control.review_request.reviewer_fallback",
  "source_control.review_request.max_reviewers", "source_control.review_request.bot_logins",
  "source_control.review_request.gating_bots", "source_control.merge.method",
  "source_control.merge.head_branch_deleted_on_merge", "source_control.merge.known_flakes",
  "source_control.merge.gh_poll_seconds", "source_control.merge.max_flake_reruns",
  "source_control.merge.nudge_after_hours", "tracker.proof_repo", "proof.action_dwell_ms",
  "proof.max_action_dwell_ms", "proof.min_clip_bytes", "proof.endframe_seconds", "proof.code_paths",
  "proof.live.needs", "proof.live.granted", "proof.live.declined", "verification.test_paths",
  "verification.extensions", "verification.test_argv", "verification.levels.change_seconds",
  "verification.levels.checkpoint_seconds", "verification.resources", "verification.detach_after_seconds",
  "verification.cadence", "verification.keep_days", "verification.agent_command", "identity.github_login",
  "identity.auth_state_file", "machine.shared_with_agents", "machine.test_token_file",
  "bugfix.reporter_fixtures", "design.docs", "design.review_models", "code_review.structure_doc",
  "code_review.sections.backend", "code_review.sections.backend_exclude", "code_review.sections.database",
  "code_review.sections.frontend", "code_review.sections.testing", "code_review.rule_docs.readability",
  "code_review.rule_docs.casing", "code_review.rule_docs.barrel_files", "code_review.db.codegen_config",
  "code_review.db.query_tool", "code_review.helpers.env_boolean", "code_review.helpers.query_boolean",
  "agent_evals.datasets.platform", "agent_evals.datasets.pull_cmd", "agent_evals.datasets.draft_dir",
  "agent_evals.datasets.sync_cmd", "agent_evals.run.turn_cmd", "agent_evals.run.sabotage_flag",
  "agent_evals.run.gate_cmd", "agent_evals.run.suite_cmd", "agent_evals.run.targeted_cmd",
  "agent_evals.run.full_suite_cmd", "agent_evals.prompt.override_env_var", "agent_evals.prompt.opt_profile",
  "agent_evals.prompt.hand_tuning_attempts", "agent_evals.prompt.promote_howto",
  "agent_evals.loop.green_runs", "agent_evals.loop.red_inventory_howto", "audit.out_of_scope",
  "audit.security_rules", "audit.slices", "audit.sweep.settle_ms", "audit.sweep.step_ms",
  "audit.sweep.eval_timeout_ms", "audit.sweep.max_attempts", "audit.chromium_path", "agent_evals.notes",
  "audit.notes", "bugfix.notes", "code_review.notes", "design.notes", "docs.notes", "identity.notes",
  "machine.notes", "product.notes", "proof.notes", "tickets.notes", "units.notes", "verification.notes",
  "project.docs_dir", "source_control.ticket.pattern", "source_control.ticket.fallback",
  "communication.audience", "communication.style", "communication.style_guide", "communication.glossary",
  "project.notes", "source_control.notes", "communication.notes",
];

/** The whole subtrees v7 clears, so a leftover key an earlier migration missed goes with them. */
export const V7_RETIRED_TREES = ["tracker", "source_control.ticket", "product", "proof", "verification", "identity", "machine", "bugfix", "design", "code_review", "agent_evals", "audit",
  "source_control.checks", "source_control.commit", "source_control.reviewer_teams", "source_control.review_request", "source_control.merge"];

/** The fields the personal part keeps at v7. */
export const V7_PERSONAL = ["communication.reader", "communication.reader_knows", "communication.reader_stumbles", "communication.reader_skips", "communication.reader_words", "communication.reader_model"];

/** The detectors that fill a v7 field: meta.detected keeps only these. */
const V7_DETECTORS = ["project-name", "github-repo", "default-branch"];

function v6ToV7(profile: Tree, part: ProfilePart = "shared"): Tree {
  if (part === "personal") {
    const out: Tree = {};
    if (profile.schema_version !== undefined) out.schema_version = profile.schema_version;
    for (const path of V7_PERSONAL) { const value = getPath(profile, path); if (value !== undefined) setPath(out, path, value); }
    return out;
  }
  const out = structuredClone(profile);
  for (const path of [...V7_RETIRED, ...V7_RETIRED_TREES, "communication.reader_model", "meta.pending"]) deletePath(out, path);
  const retired = (p: string) => [...V7_RETIRED, ...V7_RETIRED_TREES].some((r) => p === r || p.startsWith(`${r}.`)) || p === "communication.reader_model";
  const unconfirmed = getPath(out, "meta.unconfirmed");
  if (Array.isArray(unconfirmed)) {
    const kept = unconfirmed.filter((p): p is string => typeof p === "string" && !retired(p));
    if (kept.length) setPath(out, "meta.unconfirmed", kept); else deletePath(out, "meta.unconfirmed");
  }
  const detected = getPath(out, "meta.detected");
  if (Array.isArray(detected)) {
    const kept = detected.filter((d): d is string => typeof d === "string" && V7_DETECTORS.includes(d));
    if (kept.length) setPath(out, "meta.detected", kept); else deletePath(out, "meta.detected");
  }
  return out;
}

/**
 * Version 8 drops each unit's `checks`: a unit's checks (lint, type check, tests) live in its
 * check-<unit> skill, which `/ob:hello` writes and people and agents keep. A skill written from the
 * dropped settings still holds their commands.
 */
function v7ToV8(profile: Tree, part: ProfilePart = "shared"): Tree {
  if (part === "personal") return profile;
  const out = structuredClone(profile);
  const units = getPath(out, "units");
  if (units && typeof units === "object" && !Array.isArray(units)) for (const unit of Object.values(units as Tree)) if (unit && typeof unit === "object") delete (unit as Tree).checks;
  const unconfirmed = getPath(out, "meta.unconfirmed");
  if (Array.isArray(unconfirmed)) {
    const kept = unconfirmed.filter((p) => !(typeof p === "string" && /^units\.[^.]+\.checks(\.|$)/.test(p)));
    if (kept.length) setPath(out, "meta.unconfirmed", kept); else deletePath(out, "meta.unconfirmed");
  }
  return out;
}

/**
 * Version 9 drops `queue.commands`, the heavy commands that took turns in the command center's queue: ob caps no
 * machine's use, and measures what sessions run instead (docs/ob/gh-69-drop-queue-measure-usage.md on ob-records).
 */
function v8ToV9(profile: Tree, part: ProfilePart = "shared"): Tree {
  if (part === "personal") return profile;
  const out = structuredClone(profile);
  deletePath(out, "queue");
  const unconfirmed = getPath(out, "meta.unconfirmed");
  if (Array.isArray(unconfirmed)) {
    const kept = unconfirmed.filter((p) => !(typeof p === "string" && /^queue(\.|$)/.test(p)));
    if (kept.length) setPath(out, "meta.unconfirmed", kept); else deletePath(out, "meta.unconfirmed");
  }
  return out;
}

export const MIGRATIONS: Record<number, Migration> = { 1: v1ToV2, 2: v2ToV3, 3: v3ToV4, 4: v4ToV5, 5: v5ToV6, 6: v6ToV7, 7: v7ToV8, 8: v8ToV9 };
