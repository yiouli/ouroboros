/**
 * `ob profile migrate --from-pixie-swe`: turns a project's .pixie-swe/<component>/ profiles into one
 * ouroboros profile (docs/ouroboros/implementation.md section 9.4). Every pixie-swe variable is mapped to a field, dropped
 * with a reason, or listed as manual with where it goes. A component whose data the engine reads in
 * the same format is copied under .ouroboros/data/. A component ouroboros does not carry stays where
 * it is. NOTES.md files mix facts with procedure, so they are listed for a person to sort rather
 * than parsed.
 *
 * The map names each setting as schema version 5 had it. The values are migrated to the current schema the way a
 * version 5 profile is (migrations.ts): a part's commands become a unit's, a GitHub tracker the built-in ticket
 * adapter, and each value version 6 retired is kept, with its path, in project.notes.
 */
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FIELDS } from "./schema.js";
import { ensureDir, flatten, getPath, loadProfile, profileDir, ProfileError, type LoadOptions, type Tree } from "./profile.js";
import { MIGRATIONS } from "./migrations.js";
import { writeValues, type Entry } from "./set.js";

type Shape = "words" | "one" | "bool01" | "int" | "none-empty";
const NO_LLB = "ouroboros no longer manages long-lived branches; its merge step brings a branch onto a new base instead";
const NO_STATS = "ouroboros no longer reports merged-PR and line counts";
const NO_RECORDER = "ouroboros carries no recorder of its own: a browser case records its own clip when it runs";
const NO_GIF = "a Proof section links a case's clip and shows a still of its end frame, so no GIF is made";
const RUN_FOLDER = "a case's clip is kept in its run's folder, which ob cases show prints";
const CLIP_CHECK = "a recording is checked by the clip checks of the case that made it";
type Rule = { to: string; shape?: Shape; file?: true } | { drop: string } | { manual: string };

const SURFACE = "<project.surfaces_dir>/<surface>";
const name: Rule = { to: "project.name" };
const repo: Rule = { to: "project.repo" };
const trunk: Rule = { to: "source_control.trunk" };
const tracker: Rule = { drop: "a tracker display name; set tracker.kind to github, linear, jira or other" };

/** pixie-swe variable -> ouroboros field, by the variable's prefix family. */
export const MAP: Record<string, Rule> = {
  BUGFIX_PROFILE_NAME: name, BUGFIX_REPO: repo, BUGFIX_TRUNK: trunk,
  BUGFIX_ENV: { to: "deploy.shared_env.name" }, BUGFIX_TRACKER: tracker,
  BUGFIX_TICKET_FALLBACK: { to: "source_control.ticket.fallback" },
  BUGFIX_COMMIT_SUBJECT: { drop: "commit subjects follow the create-pr commit fields" },
  BUGFIX_ISOLATED_ENV_RUNBOOK: { to: "environments.runbook" },
  BUGFIX_DEPLOY_SKILL: { to: "deploy.shared_env.runbook" },
  BUGFIX_DB_READ_SKILL: { to: "environments.data.read" },
  BUGFIX_TEAM_CHANNEL: { to: "communication.slack.team_channel" },

  PR_PROFILE_NAME: name, PR_REPO: repo, PR_BASE_BRANCH: trunk,
  PR_PROTECTED_BRANCHES: { to: "source_control.protected_branches", shape: "words" },
  PR_TICKET_RE: { to: "source_control.ticket.pattern" },
  PR_TICKET_RE_SOURCE: { to: "source_control.ticket.source" },
  PR_TICKET_FALLBACK: { to: "source_control.ticket.fallback" },
  PR_BRANCH_FORM: { to: "source_control.branch_form" },
  PR_COMMIT_HEADER_MAX: { to: "source_control.commit.header_max", shape: "int" },
  PR_COMMIT_TYPES: { to: "source_control.commit.types", shape: "words" },
  PR_COMMIT_SCOPE_RULE: { to: "source_control.commit.scope_rule" },
  PR_COMMIT_TRAILERS: { to: "source_control.commit.trailers" },
  PR_COMMIT_LINE_CAP: { to: "source_control.commit.line_cap", shape: "int" },
  PR_HOOK_FILES: { to: "source_control.checks.hook_files", shape: "words" },
  PR_PACKAGE_NAME_FROM_PATH: { to: "source_control.checks.package_from_path" },
  PR_FORMAT_CMD: { to: "source_control.checks.format" },
  PR_LINT_CMD: { to: "source_control.checks.lint" },
  PR_TYPECHECK_CMD: { to: "source_control.checks.typecheck" },
  PR_FORMATCHECK_CMD: { to: "source_control.checks.format_check" },
  PR_TEST_CMD: { to: "source_control.checks.test" },
  PR_HEAVY_SUITES: { to: "source_control.checks.heavy_suites", shape: "one" },
  PR_FRONTEND_PACKAGES: { to: "source_control.frontend_paths", shape: "words" },
  PR_REVIEWER_TEAM_FRONTEND: { to: "source_control.reviewer_teams.frontend" },
  PR_REVIEWER_TEAM_BACKEND: { to: "source_control.reviewer_teams.backend" },

  LPS_PROFILE_NAME: name, LPS_REPO: repo, LPS_TRUNK: trunk,
  LPS_CHECKOUT: { drop: "a local clone path; the ownership doc is read from the repo itself" },
  LPS_REVIEW_CHANNEL_ID: { to: "source_control.review_request.review_channel.id" },
  LPS_REVIEW_CHANNEL_NAME: { to: "source_control.review_request.review_channel.name" },
  LPS_WORKSPACE_URL: { to: "communication.slack.workspace_url" },
  LPS_AUTHOR_SLACK_ID: { to: "identity.slack_user_id" },
  LPS_OWNERSHIP_DOC: { to: "source_control.review_request.ownership.doc" },
  LPS_OWNERSHIP_REF: { to: "source_control.review_request.ownership.ref" },
  LPS_REVIEWER_MAP: { to: "source_control.review_request.reviewer_map", file: true },
  LPS_REVIEWER_FALLBACK: { to: "source_control.review_request.reviewer_fallback" },
  LPS_APPROVAL_REACTIONS: { to: "source_control.review_request.approval_reactions", shape: "words" },
  LPS_BOT_LOGINS: { to: "source_control.review_request.bot_logins", shape: "words" },
  LPS_GATING_BOTS: { to: "source_control.review_request.gating_bots", shape: "words" },
  LPS_MERGE_METHOD: { to: "source_control.merge.method" },
  LPS_HEAD_BRANCH_DELETED_ON_MERGE: { to: "source_control.merge.head_branch_deleted_on_merge", shape: "bool01" },
  LPS_KNOWN_FLAKES: { to: "source_control.merge.known_flakes", shape: "none-empty" },
  LPS_NUDGE_AFTER_HOURS: { to: "source_control.merge.nudge_after_hours", shape: "int" },

  LLB_PROFILE_NAME: name, LLB_TRUNK_REF: { drop: "the trunk ref is origin/<source_control.trunk>" },
  ...Object.fromEntries(["LLB_BRANCH", "LLB_TRAILER_KEY", "LLB_REMOTE", "LLB_LOCK_PREFIX", "LLB_CI_CHECK_CMD", "LLB_TOOLING_PATHS", "LLB_SHARED_PATHS"]
    .map((k): [string, Rule] => [k, { drop: NO_LLB }])),

  REVIEW_PROFILE_NAME: name, REVIEW_REPO: repo,
  REVIEW_STRUCTURE_DOC: { to: "code_review.structure_doc" },
  REVIEW_BACKEND_RE: { to: "code_review.sections.backend" }, REVIEW_BACKEND_EXCLUDE_RE: { to: "code_review.sections.backend_exclude" },
  REVIEW_DATABASE_RE: { to: "code_review.sections.database" }, REVIEW_FRONTEND_RE: { to: "code_review.sections.frontend" },
  REVIEW_TESTING_RE: { to: "code_review.sections.testing" },
  REVIEW_READABILITY_DOC: { to: "code_review.rule_docs.readability" }, REVIEW_CASING_DOC: { to: "code_review.rule_docs.casing" },
  REVIEW_BARREL_FILE_DOC: { to: "code_review.rule_docs.barrel_files" },
  REVIEW_DB_CODEGEN_CONFIG: { to: "code_review.db.codegen_config" }, REVIEW_DB_QUERY_TOOL: { to: "code_review.db.query_tool" },
  REVIEW_ENV_BOOLEAN_HELPER: { to: "code_review.helpers.env_boolean" }, REVIEW_QUERY_BOOLEAN_HELPER: { to: "code_review.helpers.query_boolean" },

  PD_PROFILE_NAME: name, PD_TRUNK_BRANCH: trunk, PD_REMOTE: { to: "deploy.remote" },
  PD_API_ENABLED: { to: "deploy.preview.api_enabled", shape: "bool01" },
  PD_API_IRRELEVANT_PATHS: { to: "deploy.preview.api_irrelevant_paths", file: true },
  PD_STATE_DIR: { drop: "state lives under OB_STATE_HOME" },
  PD_POINTER_BRANCH: { to: "deploy.preview.pointer_branch" }, PD_BUILD_TAG_GLOB: { to: "deploy.preview.build_tag_glob" },
  PD_ECR_REPO: { to: "deploy.preview.ecr_repo" }, PD_AWS_PROFILE: { to: "deploy.preview.aws_profile" },
  PD_AWS_REGION: { to: "deploy.preview.aws_region" }, PD_DISPATCH_REPO: { to: "deploy.preview.dispatch_repo" },
  PD_DISPATCH_WORKFLOW: { to: "deploy.preview.dispatch_workflow" }, PD_DISPATCH_STACK: { to: "deploy.preview.dispatch_stack" },
  PD_ECS_CLUSTER: { to: "deploy.preview.ecs_cluster" }, PD_ECS_SERVICE: { to: "deploy.preview.ecs_service" },
  PD_HEALTH_URL: { to: "deploy.preview.health_url" }, PD_MIGRATION_DIRS: { to: "deploy.preview.migration_dirs", shape: "words" },
  PD_SCHEMA_REF_CMD: { to: "deploy.preview.schema_ref_cmd" }, PD_WEB_ENABLED: { to: "deploy.preview.web_enabled", shape: "bool01" },
  PD_VERCEL_SCOPE: { to: "deploy.preview.vercel_scope" }, PD_VERCEL_ORG_ID: { to: "deploy.preview.vercel_org_id" },
  PD_VERCEL_PROJECT_ID: { to: "deploy.preview.vercel_project_id" }, PD_WEB_PUBLIC_ENV_FILE: { to: "deploy.preview.web_public_env_file" },
  PD_WEB_REQUIRED_HTTPS_VARS: { to: "deploy.preview.web_required_https_vars", shape: "words" },
  PD_WEB_COMMIT_VAR: { to: "deploy.preview.web_commit_var" }, PD_WEB_POST_HOOK: { to: "deploy.preview.web_post_hook", file: true },
  PD_WATCH_TIMEOUT_SECS: { to: "deploy.preview.watch_timeout_secs", shape: "int" },

  E2E_PROFILE_NAME: name, E2E_RECORDER_HOME: { drop: NO_RECORDER },
  E2E_RECORD_CMD: { drop: NO_RECORDER }, E2E_AUTH_STATE_FILE: { to: "identity.auth_state_file" },
  E2E_APP_BASE_URL: { to: "environments.app.web_url" }, E2E_API_BASE_URL: { to: "environments.app.api_url" },
  E2E_READY_SELECTOR_FORM: { to: "environments.app.ready_selector_form" },
  E2E_DEV_OVERLAY_SELECTOR: { to: "environments.app.dev_overlay_selector" },
  E2E_TRACKER: tracker, E2E_TRACKER_UPLOAD_REQUEST: { to: "tracker.upload.request" },
  E2E_UPLOAD_PUT_HELPER: { to: "tracker.upload.put_helper" }, E2E_TRACKER_COMMENT: { to: "tracker.comment_embed" },
  E2E_SETUP_SKILL: { to: "environments.runbook" }, E2E_DATA_CHECK_TOOL: { to: "environments.data.read" },

  SVR_PROFILE_NAME: name, SVR_TRACKER: tracker, SVR_PRIVATE_REPO: { to: "tracker.proof_repo" },
  SVR_CLIP_DIR: { drop: RUN_FOLDER }, SVR_UPLOAD_PUT_HELPER: { to: "tracker.upload.put_helper" },

  RCA_PROFILE_NAME: name, RCA_WORKSPACE_URL: { to: "communication.slack.workspace_url" },
  RCA_AUDIENCE: { to: "communication.audience" },

  UPDATE_PROFILE_NAME: name, UPDATE_REPO: repo, UPDATE_TICKET_URL: { to: "tracker.issue_url" },
  UPDATE_TICKET_PREFIXES: { to: "tracker.prefixes", shape: "words" },

  PROFILE_NAME: name, REPO: repo, BASES: { drop: NO_STATS }, LOC_EXTRA_DATAGEN_RE: { drop: NO_STATS },
  DISPLAY_NAME: { drop: "reports use project.name" }, REPO_ROOT: { drop: "ob finds the repo root itself" },
  WEB_BASE_URL: { to: "environments.app.web_url" }, API_BASE_URL: { to: "environments.app.api_url" },
  FEATURE_ROUTE: { drop: "a route belongs to each scenario, not the profile" },
  AUTH_FAIL_URL_PATTERN: { drop: "a case that needs a signed-in user asserts it in its own steps" },
  AUTH_STATE_PATH: { to: "identity.auth_state_file" },
  VIEWPORT_WIDTH: { drop: NO_RECORDER }, VIEWPORT_HEIGHT: { drop: NO_RECORDER },
  GIF_FPS: { drop: NO_GIF }, GIF_WIDTH: { drop: NO_GIF }, GIF_COLORS: { drop: NO_GIF }, GIF_TARGET_SECONDS: { drop: NO_GIF },
  DEST_KIND: { drop: "the destination is chosen per attachment" }, DEST_EMBED_MODE: { drop: "the destination is chosen per attachment" },
  OUTPUT_DIR: { drop: RUN_FOLDER },

  EDD_PROFILE_NAME: name, EDD_STACK_HOWTO: { to: "environments.runbook" },
  EDD_PLATFORM_NAME: { to: "agent_evals.datasets.platform" }, EDD_PULL_DATASETS_CMD: { to: "agent_evals.datasets.pull_cmd" },
  EDD_DRAFT_DATASET_DIR: { to: "agent_evals.datasets.draft_dir" }, EDD_SYNC_DATASET_CMD: { to: "agent_evals.datasets.sync_cmd" },
  EDD_TURN_RUN_CMD: { to: "agent_evals.run.turn_cmd" }, EDD_SABOTAGE_FLAG: { to: "agent_evals.run.sabotage_flag" },
  EDD_GATE_CMD: { to: "agent_evals.run.gate_cmd" }, EDD_CONVERSATION_SUITE_CMD: { to: "agent_evals.run.suite_cmd" },
  EDD_OVERRIDE_ENV_VAR: { to: "agent_evals.prompt.override_env_var" }, EDD_PROMOTE_HOWTO: { to: "agent_evals.prompt.promote_howto" },
  EDD_HAND_TUNING_ATTEMPTS: { to: "agent_evals.prompt.hand_tuning_attempts", shape: "int" },
  EDD_PROMPT_OPT_PROFILE: { drop: "a prompt-opt profile name; agent_evals.prompt.opt_profile is set to the migrated .pixie-swe/prompt-opt/ when there is one" },
  EDD_REPO_CONVENTIONS: { to: "agent_evals.notes" },

  EDDL_PROFILE_NAME: name, EDDL_TARGETED_RUN_CMD: { to: "agent_evals.run.targeted_cmd" }, EDDL_FULL_SUITE_CMD: { to: "agent_evals.run.full_suite_cmd" },
  EDDL_RED_INVENTORY_HOWTO: { to: "agent_evals.loop.red_inventory_howto" }, EDDL_GREEN_RUNS: { to: "agent_evals.loop.green_runs", shape: "int" },
  EDDL_REPO_CONVENTIONS_HOWTO: { to: "agent_evals.notes" },
  EDDL_REPORT_HOWTO: { drop: "loop mode records each iteration in its state file, ${OB_STATE_HOME}/agent-edd/<project.name>/state.md" },
  EDDL_STATE_HOME: { drop: "loop state lives under OB_STATE_HOME" },

  AUDIT_PROFILE_NAME: name, AUDIT_PRODUCT: { drop: "the report's title is report.mjs --title, and the project's name is project.name" },
  AUDIT_PROTOTYPE_SOURCE: { to: "product.prototype.source_glob" }, AUDIT_PROTOTYPE_BOOT: { to: "product.prototype.boot" },
  AUDIT_PROTOTYPE_URL: { to: "product.prototype.url" }, AUDIT_PRD_SOURCE: { to: "product.prd" },
  AUDIT_CHANGELOG: { to: "product.changelog" }, AUDIT_OUT_OF_SCOPE: { to: "audit.out_of_scope" },
  AUDIT_BASELINE_DIR: { manual: `a previous audit is a surface's baseline: put its slice tables in ${SURFACE}/audits/<date>/, each table with a Req column naming the inventory id its row grades` },
  AUDIT_GATE_BRIEF: { manual: `the gate brief is per surface: fill z-verification-product-audit's assets/gate-brief.md and save it as ${SURFACE}/audits/gate-brief.md` },
  AUDIT_DEPLOYED_CHECK: { to: "deploy.shared_env.version_check" }, AUDIT_BUILD_SETUP_SKILL: { to: "environments.runbook" },
  AUDIT_RECORD_CMD: { drop: NO_RECORDER },
  AUDIT_SLICES: { to: "audit.slices", shape: "int" }, AUDIT_CHROMIUM_PATH: { to: "audit.chromium_path" },
  AUDIT_SWEEP_SETTLE_MS: { to: "audit.sweep.settle_ms", shape: "int" }, AUDIT_SWEEP_STEP_MS: { to: "audit.sweep.step_ms", shape: "int" },
  AUDIT_SWEEP_EVAL_TIMEOUT_MS: { to: "audit.sweep.eval_timeout_ms", shape: "int" }, AUDIT_SWEEP_MAX_ATTEMPTS: { to: "audit.sweep.max_attempts", shape: "int" },
  AUDIT_ACTION_DWELL_MS: { to: "proof.action_dwell_ms", shape: "int" }, AUDIT_MAX_ACTION_DWELL_MS: { to: "proof.max_action_dwell_ms", shape: "int" },
  AUDIT_STATE_HOME: { drop: "audit runs go under OB_STATE_HOME/product-audit/" },
  AUDIT_TREE: { drop: "the checkout an audit reads is chosen per run" },

  VTC_OUT_DIR: { drop: "grade-claims.mjs writes under OB_STATE_HOME/claim-grades/, or to --out" },
  VTC_VERDICTS_JSONL: { drop: "build-review.mjs takes --verdicts per run" }, VTC_TITLE: { drop: "build-review.mjs takes --title per run" },
  VTC_SPEC_ROOT: { drop: "grade-claims.mjs takes --spec-root per run, the repo root by default" },
  VTC_SPEC_GIT_DIR: { drop: "claim grading reads the working tree" }, VTC_SPEC_GIT_REF: { drop: "claim grading reads the working tree" },
  VTC_FIXTURE_CLIP: { drop: CLIP_CHECK }, VTC_MEDIA_DIR: { drop: CLIP_CHECK },
  VTC_FFMPEG: { drop: CLIP_CHECK }, VTC_FFPROBE: { drop: CLIP_CHECK },
  VTC_ENRICHMENT_JSONL: { drop: CLIP_CHECK }, VTC_SKIP_MODEL: { drop: CLIP_CHECK },
  VTC_CATALOG_FILE: { manual: `the claims are a surface's catalog rows: convert the flows into ${SURFACE}/catalog.json, which ob-engine coverage seed-catalog <surface> --write seeds from the inventory` },
  VTC_CATALOG_PATH: { manual: `the claims are a surface's catalog rows: convert the flows into ${SURFACE}/catalog.json, which ob-engine coverage seed-catalog <surface> --write seeds from the inventory` },
  VTC_RUN_RESULTS: { manual: "a run is recorded by the case that makes it: add a case for each claim with ob cases add, and ob cases run records its runs" },
  VTC_EVAL_TARGET: { manual: "the rubric's eval target is .ouroboros/data/evals/targets/claim-grade/, the name z-verification-claim-grade's labels declaration expects; move it there and point its artifact at @skills/z-verification-claim-grade/SKILL.md" },
};

/** Components ouroboros does not read; their profiles stay where they are, for the reason given. */
export const DEFERRED: Record<string, string> = {
  "design-adherence": "ouroboros does not carry design audits; pixie-swe's design-adherence keeps reading it",
  "design-gap-loop": "ouroboros does not carry the design-gap loop; pixie-swe's design-gap-loop keeps reading it",
  "prototype-ux-capture": "ouroboros does not carry prototype capture; pixie-swe's prototype-ux-capture keeps reading it",
  "proto-harness": "ouroboros does not carry the prototype harness; pixie-swe's proto-harness keeps reading it",
  "customization-audit": "it is a project skill's own profile, which ouroboros never reads",
};

/** Components the engine reads in the same format: copied whole under .ouroboros/data/. */
export const DATA_DIRS: Record<string, string> = { "coverage-catalog": "coverage", "eval-kit": "evals", labels: "labels", "prompt-opt": "prompt-opt" };
/** Label declarations of pixie-swe skills, under the ouroboros skill that now owns their spaces. */
export const LABEL_SKILLS: Record<string, string> = { "coverage-catalog": "z-verification-user-simulation", "verify-test-claim": "z-verification-claim-grade" };
/** Run output and build products that never move: the engine writes runs under the state home. */
const SKIP_DIRS = new Set(["reports", "artifact", "node_modules"]);
/** A line in a copied file that still points at pixie-swe, or at a skill by a name ouroboros does not use. */
const PIXIE_REF = /\.pixie-swe\/|plugins\/pixie-swe\/|engines\/eval-kit\/bin|@skills\/(?!z-|build\/|fix\/|help\/|investigate\/|report\/)/;

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!m) continue;
    let v = m[2]!.trim();
    if (v.startsWith('"')) v = v.slice(1, v.indexOf('"', 1) > 0 ? v.indexOf('"', 1) : undefined);
    else if (v.startsWith("'")) v = v.slice(1, v.indexOf("'", 1) > 0 ? v.indexOf("'", 1) : undefined);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]!] = v;
  }
  return out;
}

function shaped(raw: string, shape: Shape | undefined, type: unknown): unknown {
  switch (shape) {
    case "words": return raw.split(/\s+/).filter(Boolean);
    case "one": return raw ? [raw] : [];
    case "bool01": return raw === "1" || raw === "true";
    case "int": return Number(raw);
    case "none-empty": return raw === "none" ? [] : raw.split(/\s+/).filter(Boolean);
    default: return type === "integer" ? Number(raw) : raw;
  }
}

export interface MigrationReport { mapped: string[]; dropped: string[]; deferred: string[]; manual: string[]; conflicts: string[]; notes: string[]; unmapped: string[]; written: string[] }

const readJsonFile = (f: string): Record<string, unknown> => JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
const writeJsonFile = (f: string, v: unknown) => writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`);
const isEmptyDir = (d: string) => !existsSync(d) || readdirSync(d).length === 0;
function filesUnder(d: string): string[] {
  // A symlink is copied as a link and never followed, so it is neither a file to read nor a directory to walk.
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(d, e.name)) : e.isFile() ? [join(d, e.name)] : []));
}

/** Copies src to dest, skipping run output, unless dest already holds something: that is a person's merge.
 * A symlink is never copied: where it should point after the move is the person's call, so each one is
 * listed with its target to recreate by hand, and nothing is ever read or written through one. */
function copyTree(src: string, dest: string, report: MigrationReport, root: string): boolean {
  if (!isEmptyDir(dest)) { report.manual.push(`${src}: not copied, because ${dest} already holds files; merge the two by hand`); return false; }
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, {
    recursive: true,
    filter: (f) => {
      const st = lstatSync(f);
      if (st.isSymbolicLink()) {
        report.manual.push(`${relative(root, f)}: a symlink to ${readlinkSync(f)}, not copied; recreate it at ${relative(root, join(dest, relative(src, f)))} if it is still needed, aimed at where its target lives now`);
        return false;
      }
      return !(SKIP_DIRS.has(f.split(/[\\/]/).pop()!) && st.isDirectory());
    },
  });
  return true;
}

/** The moves from .pixie-swe/<component> to its place under .ouroboros/data/, most specific first. */
function dataMoves(source: string, data: string): [string, string][] {
  const moves: [string, string][] = Object.entries(DATA_DIRS).map(([c, d]) => [join(source, c), join(data, d)]);
  moves.unshift([join(source, "eval-kit", "targets"), join(data, "evals", "targets")]);
  return moves;
}

/** Where a path under .pixie-swe/ lives after the migration: the first move whose source holds it. */
function movedTarget(target: string, moves: [string, string][]): string {
  for (const [from, to] of moves) if (target === from || target.startsWith(`${from}${sep}`)) return to + target.slice(from.length);
  return target;
}

/** Each copied text file that still names a pixie-swe path or skill, with its first such line. */
function flagPixieRefs(dest: string, root: string, report: MigrationReport) {
  for (const f of filesUnder(dest)) {
    if (statSync(f).size > 1_000_000) continue;
    const lines = readFileSync(f, "utf8").split("\n");
    const i = lines.findIndex((l) => PIXIE_REF.test(l));
    if (i >= 0) report.manual.push(`${relative(root, f)}:${i + 1}: still names a pixie-swe path or skill; point it at its ouroboros place (.pixie-swe/<component>/ moved under .ouroboros/data/, and the eval binary is ob-engine eval)`);
  }
}

/** A path a moved JSON file names, re-expressed so it still reaches the same place from its new directory. */
function movedPath(value: string, oldBase: string, newBase: string, moves: [string, string][]): string {
  if (isAbsolute(value) || value.startsWith("~") || value.startsWith("@/")) return value;
  return relative(newBase, movedTarget(resolve(oldBase, value), moves)) || ".";
}

/**
 * The engine data of one component, copied under .ouroboros/data/. Each one's JSON keeps reaching
 * what it named: a coverage profile's projectRoot, a label declaration's paths and skill name, and
 * a prompt-opt profile's repoRoot.
 */
function migrateData(comp: string, cdir: string, dir: string, source: string, report: MigrationReport, put: (path: string, value: unknown, from: string) => void) {
  const data = join(dir, "data");
  const root = dirname(source);
  const moves = dataMoves(source, data);
  const dest = join(data, DATA_DIRS[comp]!);
  if (!copyTree(cdir, dest, report, root)) return;
  report.mapped.push(`${comp}/ -> ${relative(root, dest)}/`);
  if (comp === "coverage-catalog" && existsSync(join(dest, "profile.json"))) {
    // A relative projectRoot is relative to the profile. One that reaches outside the old directory
    // (the repo, say) is rewritten to reach the same place from the new one, and the project-relative
    // paths that pointed into the old directory follow it. One inside it moved with it.
    const cfg = readJsonFile(join(dest, "profile.json"));
    const pr = typeof cfg.projectRoot === "string" ? cfg.projectRoot : null;
    const oldRoot = !pr ? root : pr.startsWith("~/") ? join(process.env.HOME ?? "", pr.slice(2)) : resolve(cdir, pr);
    if (oldRoot !== cdir && !oldRoot.startsWith(`${cdir}/`)) {
      if (pr && !isAbsolute(pr) && !pr.startsWith("~")) cfg.projectRoot = relative(dest, oldRoot) || ".";
      const [from, to] = [relative(oldRoot, cdir), relative(oldRoot, dest)];
      const walk = (v: unknown): unknown => (typeof v === "string" && v.startsWith(`${from}/`) ? `${to}/${v.slice(from.length + 1)}` : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
      writeJsonFile(join(dest, "profile.json"), walk(cfg));
    }
  }
  if (comp === "labels" && existsSync(join(dest, "declarations"))) {
    for (const f of readdirSync(join(dest, "declarations")).filter((n) => n.endsWith(".json"))) {
      const decl = readJsonFile(join(dest, "declarations", f));
      const fix = (v: unknown): unknown => (typeof v === "string" && v.startsWith(".") ? movedPath(v, join(cdir, "declarations"), join(dest, "declarations"), moves) : Array.isArray(v) ? v.map(fix) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)])) : v);
      const fixed = fix(decl) as Record<string, unknown>;
      const renamed = LABEL_SKILLS[String(decl.skill)];
      if (renamed) {
        fixed.skill = renamed;
        report.manual.push(`${relative(root, join(dest, "declarations", f))}: declared for pixie-swe's ${decl.skill}, now ${renamed}.json; move its label store, ~/.pixie-swe/labels/${decl.skill}/, to ~/.ouroboros/<owner>__<repo>/labels/${renamed}/ on each machine that has one`);
        rmSync(join(dest, "declarations", f));
      }
      writeJsonFile(join(dest, "declarations", renamed ? `${renamed}.json` : f), fixed);
    }
  }
  if (comp === "prompt-opt" && existsSync(join(dest, "profile.json"))) {
    const cfg = readJsonFile(join(dest, "profile.json"));
    // Without repoRoot, prompt-opt took the repo from a .pixie-swe/prompt-opt/ location, which no
    // longer holds. A {profile_dir} path that left the old directory has to leave the new one too.
    const raw = typeof cfg.repoRoot === "string" ? cfg.repoRoot : null;
    if (raw === null) cfg.repoRoot = `{profile_dir}/${relative(dest, root)}`;
    else if (raw.startsWith("{profile_dir}")) {
      const target = resolve(cdir, `.${raw.slice("{profile_dir}".length)}`);
      if (target !== cdir && !target.startsWith(`${cdir}/`)) cfg.repoRoot = `{profile_dir}/${relative(dest, target)}`;
    }
    writeJsonFile(join(dest, "profile.json"), cfg);
    put("agent_evals.prompt.opt_profile", relative(dirname(dir), dest), `${comp}/profile.json`);
    report.mapped.push(`${comp}/profile.json -> agent_evals.prompt.opt_profile`);
  }
  flagPixieRefs(dest, root, report);
}

/**
 * The chosen version 5 values as the current schema holds them, by the version 6 and version 8 migrations, the
 * paths the version 7 schema retired, which are not written, and each unit's checks, which version 8 dropped.
 * The profile's own project name, when the import has none, names the unit the project-wide commands go to,
 * and is not written.
 */
function migrated(chosen: Map<string, { value: unknown }>, existing: Record<string, unknown>): { out: Record<string, unknown>; retired: string[]; checks: Record<string, unknown> } {
  const tree: Tree = { schema_version: 5 };
  const set = (path: string, value: unknown) => {
    const keys = path.split(".");
    let node = tree;
    for (const k of keys.slice(0, -1)) node = (typeof node[k] === "object" && node[k] !== null ? node[k] : (node[k] = {})) as Tree;
    node[keys.at(-1)!] = value;
  };
  for (const [path, { value }] of chosen) set(path, value);
  const named = getPath(tree, "project.name") !== undefined;
  if (!named && existing["project.name"] !== undefined) set("project.name", existing["project.name"]);
  const withChecks = MIGRATIONS[5]!(tree, "shared");
  const checks = Object.fromEntries(Object.entries((getPath(withChecks, "units") ?? {}) as Tree).map(([u, unit]) => [u, getPath(unit as Tree, "checks")]).filter(([, c]) => c !== undefined));
  const six = Object.entries(flatten(MIGRATIONS[7]!(withChecks, "shared"))).filter(([p]) => p !== "schema_version" && !p.startsWith("meta."));
  const out = Object.fromEntries(six.filter(([p]) => p in FIELDS || p === "units"));
  if (!named) delete out["project.name"];
  return { out, retired: six.map(([p]) => p).filter((p) => !(p in out) && p !== "project.name"), checks };
}

export function migrateFromPixieSwe(given: string, opts: LoadOptions = {}): MigrationReport {
  // Absolute and without a trailing slash, so moved paths and links compare against it as written.
  const source = resolve(given);
  const dir = opts.dir ?? profileDir();
  if (!existsSync(source)) throw new ProfileError(`no pixie-swe profiles at ${source}`);
  const report: MigrationReport = { mapped: [], dropped: [], deferred: [], manual: [], conflicts: [], notes: [], unmapped: [], written: [] };
  const chosen = new Map<string, { value: unknown; from: string }>();
  const existing = loadProfile({ ...opts, dir });
  const put = (path: string, value: unknown, from: string) => {
    const prior = chosen.get(path);
    if (prior && JSON.stringify(prior.value) !== JSON.stringify(value)) { report.conflicts.push(`${path}: kept ${JSON.stringify(prior.value)} from ${prior.from}, ignored ${JSON.stringify(value)} from ${from}`); return; }
    if (!prior) chosen.set(path, { value, from });
  };
  // create-pr first, so its values win conflicts: it owns most source-control facts.
  const components = readdirSync(source, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort((a, b) => (a === "create-pr" ? -1 : b === "create-pr" ? 1 : a.localeCompare(b)));
  for (const comp of components) {
    const cdir = join(source, comp);
    if (existsSync(join(cdir, "NOTES.md"))) report.notes.push(join(cdir, "NOTES.md"));
    if (DEFERRED[comp]) { report.deferred.push(`${comp}: kept in ${cdir}, because ${DEFERRED[comp]}`); continue; }
    if (DATA_DIRS[comp]) migrateData(comp, cdir, dir, source, report, put);
    if (existsSync(join(cdir, "config.json"))) {
      const cfg = JSON.parse(readFileSync(join(cdir, "config.json"), "utf8")) as Record<string, unknown>;
      if (Array.isArray(cfg.protectedBranches) && cfg.protectedBranches.length) put("source_control.protected_branches", cfg.protectedBranches, `${comp}/config.json`);
      for (const key of ["allowedAuthors", "subjectPattern"]) if (cfg[key] !== undefined) report.dropped.push(`${comp}/config.json ${key}: ${NO_LLB}`);
      report.mapped.push(`${comp}/config.json`);
    }
    const envPath = join(cdir, "profile.env");
    if (!existsSync(envPath)) continue;
    // A file preview-deploy read by its default name, with no variable naming it.
    if (comp === "preview-deploy" && existsSync(join(cdir, "api-irrelevant-paths.txt")) && !/^PD_API_IRRELEVANT_PATHS=/m.test(readFileSync(envPath, "utf8"))) {
      mkdirSync(join(dir, "data"), { recursive: true });
      copyFileSync(join(cdir, "api-irrelevant-paths.txt"), join(dir, "data", "api-irrelevant-paths.txt"));
      put("deploy.preview.api_irrelevant_paths", "data/api-irrelevant-paths.txt", `${comp}/api-irrelevant-paths.txt`);
      report.mapped.push(`${comp}/api-irrelevant-paths.txt -> deploy.preview.api_irrelevant_paths, a version 5 setting the version 6 migration places`);
    }
    for (const [key, raw] of Object.entries(parseEnvFile(readFileSync(envPath, "utf8")))) {
      const rule = MAP[key];
      const from = `${comp}/profile.env ${key}`;
      if (!rule) { report.unmapped.push(from); continue; }
      if ("drop" in rule) { report.dropped.push(`${from}: ${rule.drop}`); continue; }
      if (raw === "" || raw === "none" || /^none\s+[—–-]/.test(raw)) { report.dropped.push(`${from}: empty`); continue; }
      if ("manual" in rule) { report.manual.push(`${from}="${raw}": ${rule.manual}`); continue; }
      let value = shaped(raw, rule.shape, FIELDS[rule.to]?.type);
      if (rule.file) {
        const src = join(cdir, raw);
        if (existsSync(src)) {
          mkdirSync(join(dir, "data"), { recursive: true });
          copyFileSync(src, join(dir, "data", raw.split("/").pop()!));
          value = `data/${raw.split("/").pop()}`;
        }
      }
      put(rule.to, value, from);
      report.mapped.push(FIELDS[rule.to] ? `${from} -> ${rule.to}` : `${from} -> ${rule.to}, a version 5 setting the version 6 migration places`);
      if (typeof value === "string" && PIXIE_REF.test(value)) report.manual.push(`${rule.to}, from ${from}: names a pixie-swe path or skill; point it at its ouroboros place (.pixie-swe/<component>/ moved under .ouroboros/data/, and the eval binary is ob-engine eval)`);
    }
  }
  const { out: values, retired, checks } = migrated(chosen, existing.values);
  for (const p of retired) report.dropped.push(`${p}: retired by the version 7 schema, since no ob skill reads it`);
  for (const [unit, held] of Object.entries(checks)) report.manual.push(`units.${unit}.checks: the profile holds no checks since the version 8 schema, so these commands were not written; put them in the check-${unit} skill: ${JSON.stringify(held)}`);
  if (values.units !== undefined && existing.values.units !== undefined)
    report.manual.push(`units: the profile already has units, so the imported commands were not written; add them to the unit they belong to: ${JSON.stringify(values.units)}`);
  const prior = existing.values["project.notes"];
  if (typeof values["project.notes"] === "string" && typeof prior === "string" && prior && !existing.defaulted.has("project.notes")) values["project.notes"] = `${prior}\n\n${values["project.notes"]}`;
  const entries: Entry[] = Object.entries(values).filter(([p]) => p === "project.notes" || !(p in existing.values) || existing.defaulted.has(p)).map(([path, value]) => ({ path, value }));
  ensureDir(dir);
  report.written = writeValues(entries, { ...opts, dir });
  return report;
}
