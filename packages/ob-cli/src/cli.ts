/** The `ob` command. Each subcommand writes to stdout and returns an exit code. */
import { FIELDS, SCHEMA_VERSION, typeName } from "./schema.js";
import { loadProfile, localProfilePath, migrateProfile, profileDir, ProfileError } from "./profile.js";
import { readers, renderContext, renderEnv } from "./context.js";
import { setField, unsetField } from "./set.js";
import { partCommand, partOf, PART_USAGE, PROJECT, repoPath, unitsOf } from "./parts.js";
import { detectForRead, ignoreLocal, init, redetect } from "./bootstrap.js";
import { migrateFromPixieSwe } from "./migrate-pixie.js";
import { isAbsolute, join, relative, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { abandonWork, getWork, listWork, renderWorkList, repoStateDir, startWork, supervisorBlock, supervisorUnblock, takeSyncFailures, workForSession } from "./work.js";
import { runHook } from "./hooks.js";
import { mcpConfig, pluginRoot } from "./mcpconfig.js";
import { unknownProsePaths } from "./discipline.js";
import { ensureTools, withToolsPath } from "./tools.js";
import { alive } from "./lock.js";
import { forget, limitsOf, obHome, setMaxSessions, thisMachine, usageList, usageWatch } from "./usage.js";
import { ACCESS_NAMES, accessList, checkAccess, PROJECT_NAMES, PROJECT_ONLY, UNIT_NAMES, withTries, proveAccess, proveHeadless, proveInner, renderAccessList, renderProve, runningPath, waitForProof, writeLast, writeRunning, type AccessName } from "./access.js";
import { parseValue } from "./set.js";
import { partSetting } from "./profile.js";
import { leafKind } from "./schema.js";
import { envdCommand, ENVD_USAGE } from "./envd-config.js";
import { describeRun, pluginIdOf, readAuto, servicesAuto, servicesInstall, servicesStart, servicesStatus, servicesUpdate } from "./services.js";
import { storeCommand } from "./store.js";
import { clashes, commitRecords, freshen, mergeRows, pushRecords, recordsHome, recordUrl, unpushed, withRecordsLock } from "./records.js";
import { proseCommand, PROSE_USAGE } from "./prose.js";
import { adapterFor, showPullRequests, showTicket } from "./tracker/index.js";
import { renderSync, syncFails, syncSkills } from "./skills.js";

const USAGE = `usage: ob <profile|skills|part|work|tracker|access|envd|usage|context|prose|tools|services|hook|mcp-config|work-mcp|context-mcp|browser-mcp|browser-login|browser-state|browser-check|root> ...

ob profile <command>
  context <skill>             the project settings a skill uses, explained (missing ones detected, shown unconfirmed, not saved)
  env <skill>                 the same settings as shell exports, for that skill's scripts
  set <field> <value> [--unconfirmed]   write a value; +item appends to a list (personal fields go to profile.local.yaml);
                              --unconfirmed records a value nobody confirmed yet (never for a never-guessed field);
                              units.<name>.<path> merges one value into a unit, such as units.web.run.launch,
                              and units.<name> takes a whole unit as JSON, with paths
                              every set re-renders the skills (ob skills sync) and prints what changed; a refusal
                              only warns
  set units.<name> --unset    remove a unit
  redetect <field>            detect one field again, after a command failed or a path vanished
  init                        create .ouroboros/ and detect everything the repo can answer
  migrate                     write the profile migrated to the current schema; a personal part in another
                              checkout, such as the main checkout's, is left as it is (a read never writes)
  migrate --from-pixie-swe [<dir>]  import a project's .pixie-swe/ profiles
  schema                      every field with its type, users and description
  validate                    read, migrate and validate the profile
  dir                         the profile directory (where data/ files resolve); OB_PROFILE_ROOT=<checkout> makes ob read
                              that checkout's .ouroboros/ profile and state folder, while commands run from this repo
  lint-prose <file>...        report profile paths named in prose that the schema lacks

ob skills <command>           the per-project skills, rendered from their templates at .ouroboros/skills/<skill>/SKILL.md
                              to .claude/skills/<skill>/SKILL.md; a template names a profile value as {{profile:<path>}}
  sync [--check]              render run-<unit>, deploy-<unit> and observe-<unit> for each unit whose slice has a
                              value, check-<unit> for each unit, and tickets, docs and source-control for the
                              project. A skill with a slice gets generated frontmatter and the slice's facts
                              between the ob:generated markers above its template's body. A generated skill with
                              no template gets one from its current file, minus the generated block. A file with
                              damaged markers, or a template naming a value the profile lacks, more than one value
                              or a personal setting, is refused; a generated skill whose slice is empty or whose
                              unit is gone is reported as orphaned, never deleted. One line per file: written,
                              updated, unchanged, adopted, refused or orphaned. --check writes nothing and exits 1
                              when a file is missing, stale or refused

${PART_USAGE}

ob work <command>             the /ob:build record the supervisor reads (the agent writes it through the work MCP server)
  start [--ticket <ticket>]   start a build's record, or print the one this session has in flight, as JSON
  list [--all] [--machine <name|all>] [--json]
                              this machine's builds in flight (or every record); --machine names another machine, or all
  get <id>                    one record as JSON
  session <session-id>        the build in flight that Claude Code session belongs to, as JSON; exit 1 when none
  abandon <id>                the owner drops a build: it leaves the builds in flight and the supervisor stops watching it
  block <id>                  the supervisor records "manual dive in needed" when its nudges don't get the build's session going
  unblock <id>                the supervisor clears that blocker once the session works again
  dir                         this repo's state directory, where its records and run state live


ob tracker show <ticket> [--prs <ref,...>] --json   the ticket and its pull requests (a URL, #51 or 51) as JSON;
                              exit 2 when tickets.adapter is unset or not builtin:github, the one adapter ob runs so far
ob tracker prs <ref,...> --json   the pull requests (a URL, #51 or 51) as JSON, read from GitHub; needs no ticket

ob access <command>           a unit's record (build, environment, deploy, logs, traces, metrics, flags) needs
                              its unit: --part <unit>, or --path <path> for the unit that holds the path; with neither,
                              a profile of one unit means that one. tickets, docs and source_control are the project's
  prove <name>... | --all [--part <unit> | --path <path>] [--headless] [--try <setting>=<value>]...   run each proof
                              at the desk and record its result; --headless runs them in one headless Claude Code session
                              instead; --try proves a candidate without writing the profile, a unit's as
                              units.<name>.<path>=<value>: exit 0 proven, 1 failed, 2 nothing to prove, 64 usage.
                              With OB_ACCESS_DETACH=1 the proof runs in the background: it prints the pid and returns
  wait <name> [--part <unit>] [--timeout <s>]   wait for a proof of that name to end (default 540 s): exit 0 proven,
                              1 failed, 124 still running when the timeout passed
  check <name> [--part <unit> | --path <path>]   the state, for a step about to use the access; proves again
                              first when the desk result is over a day old or missing; always exits 0
  list [--part <unit> | --path <path>] [--json]   whether each access is proven on this machine: one line for each
                              record each unit holds, then tickets, docs and source_control:
                              <unit>  <name>  <state>  <age>  <call>

${ENVD_USAGE}

ob usage [<command>]          what ob sessions ran in this project on this machine, measured: each command's pattern
                              with its peak CPU, memory and disk, its runs, and whether it is heavy here (a peak above
                              this machine's total over the most sessions allowed)
  forget <pattern>            remove one pattern's measurements
  set max-sessions <n>        the most sessions this machine runs at once, which sets what is heavy (16 by default);
                              ob never stops a session from starting

ob records path               the folder of the ob-records worktree, where ob keeps the project's records
ob records save <path>...     commit and push files you wrote there; prints each one's GitHub URL
ob records status             the records commits this machine has not pushed yet, and files it kept over another machine's change
ob records push               push this machine's records commits (ob runs it in the background after each write)
ob context <command>          the project's context graph on this machine (runs ob-engine context)
  init                        writes the default ontology to context/ontology.yaml in the records, unless they hold one
  context <text>              what the text matches in the graph, what it rests on and what rests on it
  impact --file <path> | --diff <base>
                              from a file, or the files changed since <base>, up through the walked links to the
                              requirements, designs and decisions they serve, each with its chain
  get <id>                    one node, its text and every link it has
  search <text>               the nodes the text matches, best first
  record [<file>]             writes the nodes and links of a JSON document to the graph; refuses the whole document
                              when a type, a pair, a field or a quote of the owner's words is wrong
  ingest <transcript> --lines <from>:<to> --session <id>
                              has a small model name the lasting context said in those lines, and records it
                              with the files edited there resting on it; ob's session-end hook runs it
  export --area <area>        the area's requirements, as an ouroboros/requirements@1 inventory
  status                      whether the graph answers, and how many nodes and links of each kind it holds
  browser                     where Neo4j Browser shows the graph, as {"url"}
  sync                        writes the profile's units, the files git tracks, the designs and the work records
  load                        moves the record files of every area into the graph, then removes them
  backup | restore [--replace]
                              writes the graph to context/graph/ in the records, or that backup into an empty graph
                              (--replace: into this project's graph, emptied first); ob runs both itself
${PROSE_USAGE}

ob tools ensure envd          copy envd from the plugin and start it as the user's service:
                              exit 0 present or installed, 3 not on the list, 4 the install failed

ob services <command>         keep this machine's envd and command center on the builds the installed ob plugin carries (GH-972)
  install [--plugin <folder>] [--plugin-id <plugin@marketplace>] [--json]
                              write and start the updater's timer (Linux) or agent (macOS), every 30 minutes, which runs
                              update from the plugin's current user-scope install; removes the command center's own updater
  auto on|off|status [--plugin <folder> | --plugin-id <plugin@marketplace>] [--json]
                              everything ob updates by itself, on or off at once: Claude Code's auto-update for the
                              plugin's marketplace (autoUpdate on its extraKnownMarketplaces entry in ~/.claude/settings.json),
                              ob's updater timer, and the command center's updates.auto; status prints the choice, or null
  status [--plugin-id <plugin@marketplace>] [--json]
                              whether ob is out of date here: the plugin behind its marketplace (fetched first), or
                              envd or the command center unlike the plugin's builds; with the automatic-update choice
  start [--install [--plugin <folder>] [--plugin-id <plugin@marketplace>]] [--json]
                              have the service manager start one updater run in its own unit, the one the timer runs, and
                              return at once; --install installs the updater first. The session start hook runs this
  start --now [--force] [--plugin <folder> | --plugin-id <plugin@marketplace>] [--json]
                              start update --now [--force] with this ob in a transient unit of its own (Linux), outside
                              the caller and without its session token, and return at once
  update [--plugin <folder> | --plugin-id <plugin@marketplace>] [--now [--force]] [--if-auto] [--json]
                              one run of the updater: envd moves onto the plugin's bundles unless an environment is
                              changing, and the command center offers the plugin folder and runs its own automatic
                              update; only what the machine has set up is touched; --force updates the command center
                              even while its turns are open, ending its sessions. Exits 1 when an update failed

ob hook <practices|prose-guard|requirements|services|ingest>   run a hook on the JSON from stdin;
                              practices prints guidance/practices.md (OB_PRACTICES=off for nothing);
                              ingest starts ob context sync, and ob context ingest on the session's new lines, once the graph is set up;
                              each but services does nothing outside a project with .ouroboros/profile.yaml, or with OB_NESTED=1
ob mcp-config                 the plugin's MCP servers as an --mcp-config file
ob work-mcp                   the work record's MCP server on stdio: one tool for each moment of /ob:build
ob context-mcp                the context graph's MCP server on stdio: the lookup an agent runs when a message needs context
ob browser-mcp --profile vendor   the vendor browser: Playwright MCP on a persistent profile of its own, for vendors' web pages
ob browser-mcp --profile test     the test browser: Playwright MCP started fresh each session from the test user's saved sign-in
ob browser-login [--profile test] <url>   open a browser at <url> to sign in; returns when you close it (test: saves the test user's sign-in)
ob browser-state --profile test [--channel | --module]   print the file that holds the test user's saved sign-in, for a driver's Playwright storageState; --channel: the browser to launch, chrome or chromium; --module: the folder of ob's own Playwright library, for a driver's script to import instead of the project's
ob browser-check --profile test <url>   open <url> in the test browser and print the page's final URL and title
ob root                       the plugin's directory`;

export interface Io { out: (s: string) => void; err: (s: string) => void; stdin?: () => string }

export function main(argv: string[], io: Io = { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") }): number {
  const [group, cmd, ...rest] = argv;
  // What `ob tools ensure` installed comes first for every command ob runs.
  withToolsPath();
  try {
    if (group === "root") { io.out(pluginRoot()); return 0; }
    if (group === "mcp-config") { io.out(JSON.stringify(mcpConfig(), null, 2)); return 0; }
    if (group === "hook") {
      if (!cmd) { io.err(USAGE); return 64; }
      let raw = "";
      try { raw = io.stdin ? io.stdin() : readFileSync(0, "utf8"); } catch { raw = ""; }
      const r = runHook(cmd, raw);
      if (r.stdout) io.out(r.stdout);
      if (r.stderr) io.err(r.stderr);
      return r.code;
    }
    if (group === "work") return work(cmd, rest, io);
    if (group === "skills") {
      if (cmd !== "sync" || rest.some((x) => x !== "--check")) { io.err(USAGE); return 64; }
      const check = rest.includes("--check");
      const lines = syncSkills({ check });
      for (const l of lines) io.out(renderSync(l));
      if (!lines.length) io.out("the profile calls for no skills");
      return check && syncFails(lines) ? 1 : 0;
    }
    if (group === "part") {
      const p = loadProfile();
      for (const n of p.notices) io.err(`ob: ${n}`);
      return partCommand(cmd, rest, p.values, gitRoot(), io, p.unconfirmed);
    }
    if (group === "envd") return envdCommand(cmd, rest, io);
    if (group === "usage") {
      const home = obHome();
      if (cmd === undefined) { io.out(usageList(repoStateDir(), limitsOf(thisMachine(home), home))); return 0; }
      if (cmd === "forget" && rest.length) {
        const pattern = rest.join(" ");
        if (forget(repoStateDir(), pattern)) { io.out(`forgot ${pattern}`); return 0; }
        io.err(`ob: no measurements for ${pattern}`);
        return 1;
      }
      if (cmd === "set" && rest[0] === "max-sessions" && /^[1-9]\d*$/.test(rest[1] ?? "") && rest.length === 2) {
        setMaxSessions(home, Number(rest[1]));
        io.out(`max-sessions ${rest[1]}`);
        return 0;
      }
      io.err(USAGE);
      return 64;
    }
    if (group === "access") {
      if (cmd === "prove") return accessProve(rest, io);
      if (cmd === "wait") return accessWait(rest, io);
      if (cmd === "check") {
        const scope = partFlags(rest, io);
        if (!scope) return 64;
        const name = scope.args[0];
        if (scope.args.length !== 1 || !(ACCESS_NAMES as readonly string[]).includes(name!)) { io.err(USAGE); return 64; }
        if (scope.partFlag && PROJECT_ONLY.has(name as AccessName)) { io.err(`ob: ${name} is the project's only; leave out --part`); return 64; }
        const p = loadProfile();
        for (const n of p.notices) io.err(`ob: ${n}`);
        const part = resolveUnit(scope, p.values, io, [name as AccessName]);
        if (part === null) return 64;
        io.out(checkAccess(name as AccessName, { root: gitRoot(), stateDir: repoStateDir(), values: p.values, unconfirmed: p.unconfirmed, part }).text);
        return 0;
      }
      const scope = cmd === "list" ? partFlags(rest, io) : undefined;
      if (!scope || scope.args.some((x) => x !== "--json")) { io.err(USAGE); return 64; }
      const p = loadProfile();
      for (const n of p.notices) io.err(`ob: ${n}`);
      const part = scope.partFlag || scope.path ? resolveUnit(scope, p.values, io, ["build"]) : undefined;
      if (part === null) return 64;
      const rows = accessList(p.values, p.unconfirmed, repoStateDir(), new Date(), { part });
      io.out(scope.args.includes("--json") ? JSON.stringify(rows, null, 2) : renderAccessList(rows));
      return 0;
    }
    if (group === "context") return storeCommand(argv.slice(1), io);
    if (group === "records") return recordsCommand(cmd, rest, io);
    if (group === "prose") return proseCommand(cmd, rest, io);
    if (group === "services") return servicesCommand(cmd, rest, io);
    if (group === "tools") {
      if (cmd !== "ensure" || !rest.length) { io.err(USAGE); return 64; }
      const r = ensureTools(rest);
      for (const l of r.lines) io.out(l);
      return r.code;
    }
    if (group !== "profile" || !cmd) { io.err(USAGE); return 64; }
    switch (cmd) {
      case "context":
      case "env": {
        const skill = rest[0];
        if (!skill) { io.err(USAGE); return 64; }
        const p = loadProfile();
        for (const n of p.notices) io.err(`ob: ${n}`);
        // Detected values are shown as unconfirmed and never written by a read.
        for (const e of detectForRead(skill)) {
          p.values[e.path] = e.value;
          p.defaulted.delete(e.path);
          p.unconfirmed.add(e.path);
          io.err(`ob: detected ${e.path} (unconfirmed, not saved; confirm it with ob profile set)`);
        }
        io.out(cmd === "context" ? renderContext(p, skill) : renderEnv(p, skill));
        return 0;
      }
      case "set": {
        // --local is gone: a personal field goes to profile.local.yaml by itself, and a shared one only to profile.yaml.
        if (rest.some((a) => a.startsWith("--") && a !== "--unconfirmed" && a !== "--unset")) { io.err(USAGE); return 64; }
        const [path, value] = rest.filter((a) => a !== "--unconfirmed" && a !== "--unset");
        if (rest.includes("--unset")) {
          if (!path || value !== undefined || rest.includes("--unconfirmed")) { io.err(USAGE); return 64; }
          io.out(unsetField(path));
          autoSync(io);
          return 0;
        }
        if (!path || value === undefined) { io.err(USAGE); return 64; }
        io.out(setField(path, value, { unconfirmed: rest.includes("--unconfirmed") }));
        autoSync(io);
        // The first personal value creates profile.local.yaml, which must never be committed.
        if (existsSync(localProfilePath(profileDir())) && ignoreLocal(profileDir())) io.out("added .ouroboros/profile.local.yaml to .gitignore");
        return 0;
      }
      case "redetect": {
        if (!rest[0]) { io.err(USAGE); return 64; }
        io.out(redetect(rest[0]));
        return 0;
      }
      case "init":
        for (const n of init()) io.out(n);
        return 0;
      case "migrate": {
        if (rest[0] === undefined) {
          const notices = migrateProfile();
          for (const n of notices) io.out(n);
          if (!notices.length) io.out(`the profile is at schema v${SCHEMA_VERSION} already`);
          return 0;
        }
        if (rest[0] !== "--from-pixie-swe") { io.err(USAGE); return 64; }
        let root = process.cwd();
        try { root = execFileSync("git", ["rev-parse", "--show-toplevel"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { /* not a repo */ }
        const r = migrateFromPixieSwe(rest[1] ?? join(root, ".pixie-swe"));
        io.out(`mapped ${r.mapped.length} setting(s); wrote ${r.written.length} field(s)`);
        for (const w of r.written) io.out(`  ${w}`);
        if (r.conflicts.length) { io.out("conflicts (first value kept):"); for (const c of r.conflicts) io.out(`  ${c}`); }
        if (r.dropped.length) { io.out("not carried over:"); for (const d of r.dropped) io.out(`  ${d}`); }
        if (r.manual.length) { io.out("to move by hand (each says where it goes):"); for (const m of r.manual) io.out(`  ${m}`); }
        if (r.deferred.length) { io.out("left in place:"); for (const d of r.deferred) io.out(`  ${d}`); }
        if (r.notes.length) { io.out("NOTES.md files to sort by hand (facts become fields; procedures belong in project docs or a project skill):"); for (const n of r.notes) io.out(`  ${n}`); }
        if (r.unmapped.length) { io.err(`ob: ${r.unmapped.length} variable(s) have no mapping:`); for (const u of r.unmapped) io.err(`  ${u}`); return 1; }
        return 0;
      }
      case "lint-prose": {
        let bad = 0;
        for (const f of rest) for (const path of unknownProsePaths(readFileSync(f, "utf8"))) { io.out(`${f}: unknown profile field ${path}`); bad++; }
        return bad ? 1 : 0;
      }
      case "schema":
        io.out(`profile schema v${SCHEMA_VERSION}`);
        const users = readers();
        for (const [k, d] of Object.entries(FIELDS))
          io.out(`${k}  (${typeName(d.type)}${d.personal ? ", personal" : ""}${d.neverGuess ? ", never guessed" : ""})  used by ${users[k]!.join(", ")}\n    ${d.description}`);
        return 0;
      case "dir": io.out(profileDir()); return 0;
      case "validate": {
        const p = loadProfile();
        for (const n of p.notices) io.err(`ob: ${n}`);
        io.out(p.exists ? `profile at ${p.dir} is valid (schema v${SCHEMA_VERSION})` : `no profile at ${p.dir}; defaults apply`);
        return 0;
      }
      default:
        io.err(USAGE);
        return 64;
    }
  } catch (e) {
    if (e instanceof ProfileError) { io.err(`ob: ${e.message}`); return 1; }
    throw e;
  }
}

/** After `ob profile set`: re-renders every skill and prints what changed; a refusal or failure only warns. */
function autoSync(io: Io): void {
  try {
    for (const l of syncSkills()) {
      if (l.status === "unchanged" || l.status === "orphaned") continue;
      if (l.status === "refused") io.err(`ob: warning: skill not synced: ${renderSync(l)}`);
      else io.out(`skill ${renderSync(l)}`);
    }
  } catch (e) {
    io.err(`ob: warning: skills not synced: ${e instanceof Error ? e.message : String(e)}`);
  }
}

interface PartFlags { args: string[]; partFlag?: string; path?: string }

/** Takes `--part <name>` and `--path <path>` out of the arguments; undefined, after saying why, when they are wrong. */
function partFlags(args: string[], io: Io): PartFlags | undefined {
  const out: PartFlags = { args: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--part" || a === "--path") {
      const v = args[++i];
      if (!v || v.startsWith("--")) { io.err(`ob: ${a} takes a value`); return undefined; }
      if (a === "--part") out.partFlag = v; else out.path = v;
    } else out.args.push(a);
  }
  if (out.partFlag && out.path) { io.err("ob: give --part or --path, not both"); return undefined; }
  return out;
}

/**
 * The unit the flags name for the names given: `--part`, the unit that holds `--path`, or the profile's one
 * unit when it has exactly one. Undefined when every name is the project's; null, after saying why, when a
 * unit's name has no unit or the profile lacks the one named.
 */
function resolveUnit(f: PartFlags, values: Record<string, unknown>, io: Io, names: readonly AccessName[], tries: Record<string, unknown> = {}): string | undefined | null {
  const units = Object.keys(unitsOf(withTries(values, tries)));
  const needed = names.some((n) => !PROJECT_ONLY.has(n));
  if (f.path) {
    const unit = partOf(repoPath(f.path, gitRoot()), withTries(values, tries));
    if (unit !== PROJECT || !needed) return unit === PROJECT ? undefined : unit;
    io.err(`ob: no unit's paths hold ${f.path}; ob part list names the units`);
    return null;
  }
  if (f.partFlag) {
    if (units.includes(f.partFlag)) return f.partFlag;
    io.err(`ob: the profile has no unit named ${f.partFlag}; ob part list names them`);
    return null;
  }
  if (!needed) return undefined;
  if (units.length === 1) return units[0];
  const own = names.filter((n) => !PROJECT_ONLY.has(n));
  io.err(`ob: ${own.join(", ")} belong${own.length > 1 ? "" : "s"} to a unit: name it with --part <unit> or --path <path>${units.length ? ` (the units: ${units.join(", ")})` : "; the profile has no units"}`);
  return null;
}

/**
 * `ob access prove <name>... | --all [--part <name> | --path <path>] [--headless] [--try <setting>=<value>]...`:
 * 0 all proven, 1 any failed, 2 nothing to prove.
 */
function accessProve(args: string[], io: Io): number {
  const scope = partFlags(args, io);
  if (!scope) return 64;
  const names: AccessName[] = [];
  const tries: Record<string, unknown> = {};
  let all = false;
  let headless = false;
  let inner: string | undefined;
  const rest = scope.args;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--all") { all = true; continue; }
    if (a === "--headless") { headless = true; continue; }
    if (a === "--inner") { inner = rest[++i]; if (!inner) { io.err(USAGE); return 64; } continue; }
    if (a === "--try") {
      const kv = rest[++i] ?? "";
      const at = kv.indexOf("=");
      const key = kv.slice(0, at);
      const raw = kv.slice(at + 1);
      const inPart = at > 0 ? partSetting(key) : undefined;
      if (at < 1 || (!FIELDS[key] && !inPart)) { io.err(`ob: --try takes <setting>=<value> with a setting of the schema or units.<name>.<path>, not ${JSON.stringify(kv)}`); return 64; }
      if (inPart) {
        const leaf = leafKind(inPart.leaf)!;
        tries[key] = parseValue({ type: leaf, title: "", description: "" }, raw);
      } else tries[key] = parseValue(FIELDS[key]!, raw);
      continue;
    }
    if (!(ACCESS_NAMES as readonly string[]).includes(a)) { io.err(`ob: ${a} is not one of ${ACCESS_NAMES.join(", ")}`); return 64; }
    names.push(a as AccessName);
  }
  // Either --all or at least one name, never both.
  if (all ? names.length > 0 : names.length === 0) { io.err(USAGE); return 64; }
  const shared = names.filter((n) => PROJECT_ONLY.has(n));
  if (scope.partFlag && shared.length) { io.err(`ob: ${shared.join(", ")} ${shared.length > 1 ? "are" : "is"} the project's only; leave out --part`); return 64; }
  if (inner) {
    // Inside the headless session: the record comes from the inner file, never the profile.
    if (names.length !== 1 || headless || all) { io.err(USAGE); return 64; }
    const o = proveInner(names[0]!, inner, gitRoot());
    io.out(renderProve(o));
    return o.code;
  }
  const p = loadProfile();
  for (const n of p.notices) io.err(`ob: ${n}`);
  // --all with no unit named proves the project's names, and the units' when the profile has only one.
  const units = Object.keys(unitsOf(withTries(p.values, tries)));
  const asked = all ? (scope.partFlag || scope.path ? UNIT_NAMES : units.length === 1 ? ACCESS_NAMES : PROJECT_NAMES) : names;
  const part = resolveUnit(scope, p.values, io, asked, tries);
  if (part === null) return 64;
  const input = { root: gitRoot(), stateDir: repoStateDir(), values: p.values, unconfirmed: p.unconfirmed, tries, part };
  const which = [...asked];
  const running = { names: which, part: part ?? null, headless, at: new Date().toISOString() };
  if (process.env.OB_ACCESS_DETACH === "1") {
    // The same command in a child process of its own; the marker is written before this returns, so a wait never misses it.
    const env: NodeJS.ProcessEnv = { ...process.env, OB_ACCESS_DETACHED: "1" };
    delete env.OB_ACCESS_DETACH;
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "access", "prove", ...args], { cwd: process.cwd(), env, detached: true, stdio: "ignore" });
    if (!child.pid) { io.err("ob: could not start the proof in the background"); return 1; }
    writeRunning(input.stateDir, child.pid, running);
    child.unref();
    io.out(`started the proof of ${which.join(", ")}${part ? ` for ${part}` : ""} in the background (pid ${child.pid}); ob access wait ${which[0]}${part ? ` --part ${part}` : ""} waits for it`);
    return 0;
  }
  // A marker while the proof runs, so a caller waiting on it (ob access wait, an eval's next turn) can tell.
  const marker = runningPath(input.stateDir, process.pid);
  if (process.env.OB_ACCESS_DETACHED !== "1") writeRunning(input.stateDir, process.pid, running);
  let outcomes;
  try {
    outcomes = headless ? proveHeadless(which, input) : which.map((name) => proveAccess(name, input));
    for (const o of outcomes) writeLast(input.stateDir, o.name, part ?? null, o.code, renderProve(o));
  } finally {
    rmSync(marker, { force: true });
  }
  for (const o of outcomes) if (!all || o.code !== 2) io.out(renderProve(o));
  if (outcomes.some((o) => o.code === 1)) return 1;
  return !all && outcomes.some((o) => o.code === 2) ? 2 : 0;
}

/** `ob access wait <name> [--part <name>] [--timeout <s>]`: 0 proven, 1 failed, 124 still running at the timeout. */
function accessWait(args: string[], io: Io): number {
  const scope = partFlags(args, io);
  if (!scope || scope.path) { if (scope) io.err(USAGE); return 64; }
  let timeout = 540;
  const rest = [...scope.args];
  const t = rest.indexOf("--timeout");
  if (t >= 0) {
    const v = rest[t + 1] ?? "";
    if (!/^\d+(\.\d+)?$/.test(v)) { io.err("ob: --timeout takes seconds"); return 64; }
    timeout = Number(v);
    rest.splice(t, 2);
  }
  const name = rest[0];
  if (rest.length !== 1 || !(ACCESS_NAMES as readonly string[]).includes(name!)) { io.err(USAGE); return 64; }
  if (scope.partFlag && PROJECT_ONLY.has(name as AccessName)) { io.err(`ob: ${name} is the project's only; leave out --part`); return 64; }
  let unit: string | null = scope.partFlag ?? null;
  if (!unit && !PROJECT_ONLY.has(name as AccessName)) {
    // The same unit the proof took when it was given none: the profile's only one.
    const units = Object.keys(unitsOf(loadProfile().values));
    unit = units.length === 1 ? units[0]! : null;
  }
  const w = waitForProof(repoStateDir(), name as AccessName, unit, timeout, alive);
  (w.code === 124 ? io.err : io.out)(w.text);
  return w.code;
}

/** The repo's root, or the current directory outside a repo. */
function gitRoot(): string {
  try { return execFileSync("git", ["rev-parse", "--show-toplevel"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { return process.cwd(); }
}

function work(cmd: string | undefined, rest: string[], io: Io): number {
  try { return workCommand(cmd, rest, io); } finally { for (const f of takeSyncFailures()) io.err(f); }
}

function workCommand(cmd: string | undefined, rest: string[], io: Io): number {
  switch (cmd) {
    case "start": io.out(JSON.stringify(startWork(opt(rest, "--ticket")), null, 2)); return 0;
    case "list": {
      const machine = opt(rest, "--machine");
      const records = listWork(undefined, rest.includes("--all"), ...(machine ? [machine] : []));
      io.out(rest.includes("--json") ? JSON.stringify(records, null, 2) : renderWorkList(records));
      return 0;
    }
    case "dir": io.out(repoStateDir()); return 0;
    case "get": { if (!rest[0]) { io.err(USAGE); return 64; } io.out(JSON.stringify(getWork(rest[0]), null, 2)); return 0; }
    case "session": {
      if (!rest[0]) { io.err(USAGE); return 64; }
      const rec = workForSession(rest[0]);
      if (!rec) return 1;
      io.out(JSON.stringify(rec, null, 2));
      return 0;
    }
    case "abandon": {
      if (!rest[0]) { io.err(USAGE); return 64; }
      io.out(`${abandonWork(rest[0]).id}: abandoned`);
      return 0;
    }
    case "block": {
      if (!rest[0]) { io.err(USAGE); return 64; }
      io.out(`${rest[0]}: ${supervisorBlock(rest[0]).id} manual dive in needed`);
      return 0;
    }
    case "unblock": {
      if (!rest[0]) { io.err(USAGE); return 64; }
      const b = supervisorUnblock(rest[0]);
      io.out(`${rest[0]}: ${b ? `${b.id} cleared` : "no supervisor blocker open"}`);
      return 0;
    }
    default: io.err(USAGE); return 64;
  }
}

/** Runs one ob command, the asynchronous ones (`ob tracker`) included. */
export async function run(argv: string[], io: Io = { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") }): Promise<number> {
  if (argv[0] === "usage" && argv[1] === "watch") return usageWatch(repoStateDir());
  if (argv[0] !== "tracker") return main(argv, io);
  withToolsPath();
  const [, cmd, ticket, ...rest] = argv;
  if (cmd === "prs" && ticket && !ticket.startsWith("--")) {
    try {
      const refs = ticket.split(",").map((p) => p.trim()).filter(Boolean);
      io.out(JSON.stringify(await showPullRequests(loadProfile(), refs), null, 2));
      return 0;
    } catch (e) {
      io.err(`ob: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }
  if (cmd !== "show" || !ticket || ticket.startsWith("--")) { io.err(USAGE); return 64; }
  try {
    const profile = loadProfile();
    const adapter = adapterFor(profile);
    if (!adapter) { io.err(`ob: the ticket adapter ${String(profile.values["tickets.adapter"] || "(none set)")} is not one ob runs; ob runs only builtin:github so far`); return 2; }
    const prs = (opt(rest, "--prs") ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    io.out(JSON.stringify(await showTicket(adapter, profile, ticket, prs), null, 2));
    return 0;
  } catch (e) {
    io.err(`ob: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

/** The value after a flag, or undefined. */
const opt = (args: string[], name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

/** `ob services ...` (GH-972). */
function servicesCommand(cmd: string | undefined, rest: string[], io: Io): number {
  const flag = (name: string) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  if (cmd === "install") {
    const root = flag("--plugin") ?? pluginRoot();
    const pluginId = flag("--plugin-id") ?? pluginIdOf(root);
    if (!pluginId) { io.err(`ob: ${root} is not a plugin Claude Code installed; name its id with --plugin-id <plugin>@<marketplace>`); return 64; }
    const r = servicesInstall({ pluginId });
    if (rest.includes("--json")) io.out(JSON.stringify(r));
    else io.out(r.installed ? `ob services: updater ${r.changed ? "installed" : "already installed"} (${r.units.join(", ")})${r.legacy_removed ? "; removed the command center's own updater" : ""}` : `ob services: not installed: ${r.message}`);
    return r.installed ? 0 : 1;
  }
  if (cmd === "auto") {
    const mode = rest[0];
    if (mode === "status") { io.out(rest.includes("--json") ? JSON.stringify({ auto: readAuto() }) : `ob services: automatic updates ${({ true: "on", false: "off", null: "not chosen yet" } as Record<string, string>)[String(readAuto())]}`); return 0; }
    if (mode !== "on" && mode !== "off") { io.err(USAGE); return 64; }
    const root = flag("--plugin") ?? pluginRoot();
    const pluginId = flag("--plugin-id") ?? pluginIdOf(root);
    if (!pluginId) { io.err(`ob: ${root} is not a plugin Claude Code installed; name its id with --plugin-id <plugin>@<marketplace>`); return 64; }
    try {
      const r = servicesAuto(mode === "on", { pluginId });
      io.out(rest.includes("--json") ? JSON.stringify(r) : `ob services: automatic updates ${mode}: the ${r.marketplace} marketplace, ob's updater and the command center (${r.command_center})`);
      return 0;
    } catch (err) {
      io.err(`ob: ${(err as Error).message}`);
      return 1;
    }
  }
  if (cmd === "status") {
    const pluginId = flag("--plugin-id") ?? pluginIdOf(flag("--plugin") ?? pluginRoot());
    if (!pluginId) { io.err(`ob: name the plugin with --plugin-id <plugin>@<marketplace>`); return 64; }
    const r = servicesStatus({ pluginId });
    io.out(rest.includes("--json") ? JSON.stringify(r) : r.outdated ? `ob is out of date: ${[r.plugin.outdated && `the plugin (${r.plugin.installed} -> ${r.plugin.latest})`, r.envd.outdated && "envd", r.command_center.outdated && "the command center"].filter(Boolean).join(", ")}` : "ob is up to date");
    return 0;
  }
  if (cmd === "start") {
    if (rest.includes("--install")) {
      const root = flag("--plugin") ?? pluginRoot();
      const pluginId = flag("--plugin-id") ?? pluginIdOf(root);
      if (!pluginId) { io.err(`ob: ${root} is not a plugin Claude Code installed; name its id with --plugin-id <plugin>@<marketplace>`); return 64; }
      const i = servicesInstall({ pluginId });
      if (!i.installed) { io.out(rest.includes("--json") ? JSON.stringify({ started: false, message: i.message }) : `ob services: not installed: ${i.message}`); return 1; }
    }
    let now: { ob: string; pluginId: string; force: boolean } | undefined;
    if (rest.includes("--now")) {
      const pluginId = flag("--plugin-id") ?? pluginIdOf(flag("--plugin") ?? pluginRoot());
      if (!pluginId) { io.err(`ob: name the plugin with --plugin-id <plugin>@<marketplace>`); return 64; }
      now = { ob: resolve(process.argv[1] ?? ""), pluginId, force: rest.includes("--force") };
    }
    const r = servicesStart(now ? { now } : {});
    io.out(rest.includes("--json") ? JSON.stringify(r) : r.started ? `ob services: updater run started${r.unit ? ` (${r.unit})` : ""}` : `ob services: updater run not started: ${r.message}`);
    return r.started ? 0 : 1;
  }
  if (cmd === "update") {
    const wait = flag("--answer-wait");
    const r = servicesUpdate({
      ...(flag("--plugin") ? { plugin: flag("--plugin")! } : {}),
      ...(flag("--plugin-id") ? { pluginId: flag("--plugin-id")! } : {}),
      ...(wait ? { answerWaitMs: Number(wait) * 1000 } : {}),
      ...(rest.includes("--now") ? { now: true } : {}),
      ...(rest.includes("--if-auto") ? { ifAuto: true } : {}),
      ...(rest.includes("--force") ? { force: true } : {}),
    });
    if (rest.includes("--json")) io.out(JSON.stringify(r));
    else for (const l of describeRun(r)) io.out(l);
    return r.envd.outcome === "failed" || r.command_center.outcome === "failed" ? 1 : 0;
  }
  io.err(USAGE);
  return 64;
}

/** `ob records path|save|status|push`, and git's `merge-rows` driver: the records worktree of a project that keeps its records on ob-records. */
function recordsCommand(cmd: string | undefined, rest: string[], io: Io): number {
  if (cmd === "merge-rows" && rest.length === 4) return mergeRows(rest[0]!, rest[1]!, rest[2]!, rest[3]!) ? 0 : 1;
  const home = recordsHome();
  if (!home) { io.err("ob: this project keeps no records on an ob-records branch, so its records are in the checkout"); return 1; }
  if (cmd === "path" && !rest.length) { io.out(home); return 0; }
  if (cmd === "status" && !rest.length) { io.out(`${unpushed(home)} records commits not pushed`); const c = clashes(home); if (c) io.out(c.trimEnd()); return 0; }
  if (cmd === "push" && !rest.length) {
    const why = pushRecords(home);
    if (why) io.err(`ob: ${why}`);
    return why ? 1 : 0;
  }
  if (cmd === "save" && rest.length) {
    const paths = rest.map((p) => relative(home, resolve(p)));
    const outside = paths.find((p) => p.startsWith("..") || isAbsolute(p));
    if (outside) { io.err(`ob: ${outside} is outside the records folder ${home}`); return 64; }
    // Committed before the push fetches, so another machine's change to the same file never stashes this one away.
    withRecordsLock(home, () => commitRecords(home, `ob records save ${paths.join(" ")}`, paths));
    const why = pushRecords(home);
    for (const p of paths) io.out(recordUrl(home, p));
    if (why) { io.err(`ob: saved here but not pushed: ${why}`); return 1; }
    return 0;
  }
  io.err(USAGE);
  return 64;
}
