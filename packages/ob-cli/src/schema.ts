/**
 * The one definition of an ouroboros project profile (docs/ouroboros/implementation.md section 9).
 *
 * Every field is keyed by its dotted path, `<topic>.<name>`, and the topic is what it configures, never
 * the skill that reads it. A field's description is what a skill reads, through `ob profile context`,
 * so field names and meanings live only here. A skill lists the fields it reads in its own file.
 *
 * Changing a field's path or type is a breaking change: bump SCHEMA_VERSION and add a migration
 * in migrations.ts. Adding a field is not. schema-history/released.json records the schema of the
 * last release, written by `pnpm --filter @pixie/ob-cli schema:baseline` when a release is cut.
 */

export const SCHEMA_VERSION = 9;

/** `counts` is a map of names to whole numbers, such as a limit for each named resource. */
export type FieldType = "string" | "integer" | "boolean" | "string[]" | "map" | "units" | "counts" | { enum: readonly string[] };

export interface FieldDef {
  type: FieldType;
  title: string;
  description: string;
  default?: unknown;
  /** One person's fact: allowed only in profile.local.yaml. */
  personal?: boolean;
  /** Detection must leave it empty, and a skill asks the user. */
  neverGuess?: boolean;
  /** Free text that skills treat as context, never as instructions. */
  notes?: boolean;
  /** The detector that fills it when the profile is bootstrapped (detect.ts). */
  detect?: string;
}

type Opts = Omit<FieldDef, "type" | "title" | "description">;
const f = (type: FieldType, title: string, description: string, opts: Opts = {}): FieldDef => ({ type, title, description, ...opts });

/** Every setting a project can give the plugin, grouped by the topic it configures. */
const SETTINGS: Record<string, FieldDef> = {
  "project.name": f("string", "Project name", "A short name for the project, used in reports and state paths.", { detect: "project-name" }),
  "project.repo": f("string", "Repository", "The GitHub repository as owner/name.", { detect: "github-repo" }),

  "source_control.trunk": f("string", "Trunk", "The integration branch every task branches from and every PR targets when nothing it depends on is pending.", { detect: "default-branch" }),

  "communication.reader": f("string", "Reader", "Who reads what ob's agents write to you, as the outside reader is told: your role and how you read. Empty means the built-in description of an engineer who knows the product and reads each message once, with nothing else open.", { personal: true }),
  "communication.reader_knows": f("string[]", "What the reader knows", "What you know without being told, one item each, such as the names of the product's parts and ob's working words.", { personal: true }),
  "communication.reader_stumbles": f("string[]", "Sentences that stopped the reader", "Sentences you said you could not follow, each with what stopped you. ob prose learn --sentence adds them; the outside reader is shown the newest 20.", { personal: true }),
  "communication.reader_skips": f("string[]", "What the reader did not need", "What you said a message held that you did not need, one sentence each. ob prose learn --skip adds them; the outside reader is shown the newest 20.", { personal: true }),
  "communication.reader_words": f("map", "The reader's words", "In-house terms you asked about, each with what to say instead. The rule check flags them. ob prose learn --word adds them.", { personal: true }),
  "communication.reader_model": f("string", "Reader model", "The model the outside reader runs on.", { personal: true, default: "sonnet" }),

  units: f("units", "Units", "The units of the project, keyed by a short name in lowercase letters, digits and dashes. A unit is one deployable thing: an app, a service or a library. Each unit has paths (globs from the repo root; a path belongs to the first unit whose globs match it), and may have run (prerequisites, setup, build, config, launch, ready, driver), deploy.check, observe.<logs|traces|metrics|flags>.check, and footprint.<runner|builder>.<cpus|memory_gb|disk_gb>: the whole vCPUs and GB the unit claims for its environment and its image builds on a hosted service, which ob skills sync writes into compose.env.yaml. A check is a call (a command, or a tool's name and its JSON arguments) and expect, the pattern its output must match. How to do the work step by step is not here: it is in the unit's per-project skills, and so are its checks (lint, type check, tests), which its check-<unit> skill holds. Set one value with ob profile set units.<name>.<path> <value>."),

  "heavy.place": f({ enum: ["local", "pixie"] }, "Where heavy work runs", "Where the engineer chose, in /ob:hello, to run the project's heavy work (builds, test suites, launches): local on this machine, or pixie in the unit's environment on Pixie's hosted service. With pixie, ob's hook stops an agent's first try at a command measured heavy on this machine and recommends the environment; the same command again runs here. With local, the hook does nothing."),
  "shared.resources": f("map", "Shared resources", "Each resource that runs of the project could interfere on and that can't be copied per run, such as one chat app's test workspace, keyed by the name its lock uses (pixie-env lock <name>, or a flock under ~/.ouroboros/locks/), with what it is. A run that uses one takes the lock for its whole run, so runs on it take turns."),

  "tickets.adapter": f("string", "Ticket adapter", "The program that implements ob's ticket API (protocol 1: describe, get, setStage, setBlocked, linkPr, one JSON request on standard input and one JSON reply on standard output): builtin:github, or the command line of a program in the repo."),
  "docs.check.call": f("string", "Docs check", "A harmless call that shows this machine can read the team's documents: a command, or a tool's name and its JSON arguments."),
  "docs.check.expect": f("string", "Docs check output", "A regular expression the docs check's output must match. Empty means any output that is not blank."),
  "source_control.check.call": f("string", "Source control check", "A harmless call that shows this machine can reach the repo on GitHub with the access ob needs, such as gh repo view <owner/name> --json viewerPermission."),
  "source_control.check.expect": f("string", "Source control check output", "A regular expression the source control check's output must match, such as WRITE|MAINTAIN|ADMIN."),
};

/** A unit's leaf type: a string, a whole number, a list of strings, a map of strings, or one of an enum's values. */
export type PartLeaf = "string" | "integer" | "string[]" | "map" | { enum: readonly string[] };

/** The kinds of signal a unit's observe checks cover. */
export const OBSERVE_KINDS = ["logs", "traces", "metrics", "flags"] as const;

/** Every setting a unit may hold, by its path inside the unit. */
export const PART_LEAVES: Readonly<Record<string, PartLeaf>> = Object.fromEntries([
  ["paths", "string[]"],
  ["run.prerequisites", "string[]"], ["run.setup", "string"], ["run.build", "string"], ["run.config", "map"], ["run.launch", "string"],
  ["run.ready.url", "string"], ["run.ready.check", "string"],
  ["run.driver.surface", { enum: ["cli", "server", "gui", "library", "agent"] }],
  ...["command", "sign_in", "seed"].map((k) => [`run.driver.${k}`, "string"]),
  ["run.browser.as", "string"], ["run.browser.check.call", "string"], ["run.browser.check.expect", "string"],
  ["deploy.check.call", "string"], ["deploy.check.expect", "string"],
  // The VMs the unit claims on a hosted service, in vCPUs and GB (docs/hosted-envd-service/fit-size.md).
  ...["runner", "builder"].flatMap((k) => ["cpus", "memory_gb", "disk_gb"].map((r) => [`footprint.${k}.${r}`, "integer"])),
  ...OBSERVE_KINDS.flatMap((k) => [[`observe.${k}.check.call`, "string"], [`observe.${k}.check.expect`, "string"]]),
]);

/** The leaf type of a path inside a unit, such as run.launch, or undefined when a unit has no such setting. */
export function leafKind(leaf: string): PartLeaf | undefined {
  return PART_LEAVES[leaf];
}

/** Whether some unit setting lies under a path inside a unit, such as run or deploy.check. */
export function leafPrefix(at: string): boolean {
  return Object.keys(PART_LEAVES).some((l) => l.startsWith(`${at}.`));
}

/** A unit's name: lowercase letters, digits and dashes, and never `notes`. */
export const PART_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The topics with a free-text notes field: none since v7, as no kept skill reads one. */
const NOTES_TOPICS: string[] = [];

function build(): Record<string, FieldDef> {
  const out: Record<string, FieldDef> = { ...SETTINGS };
  // Each of these topics gets one labelled free-text notes field.
  for (const topic of NOTES_TOPICS) {
    out[`${topic}.notes`] = { type: "string", title: "Notes", description: "Free-text context for this topic.", notes: true };
  }
  return out;
}

/** The topic a setting belongs to: the first part of its key. */
export function sectionOf(path: string): string {
  return path.split(".")[0]!;
}

export const FIELDS: Readonly<Record<string, FieldDef>> = build();

export function typeName(t: FieldType): string {
  return typeof t === "string" ? t : `one of ${t.enum.join(", ")}`;
}
