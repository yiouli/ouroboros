import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { END, header, main, setField, skillSpecs, syncFails, syncSkills } from "../src/index.js";
import { profileDirWith } from "./helpers.js";

const PROFILE = `schema_version: 6
units:
  api:
    paths: ['services/api/**']
    run:
      prerequisites: [go 1.23]
      setup: make deps
      build: 'make build | tee build.txt'
      launch: make run
      ready: { url: 'http://localhost:8080/healthz' }
      driver: { surface: server, command: .claude/skills/run-api/smoke.sh }
    deploy:
      check: { call: 'curl -s https://api.example.com/version', expect: 'v[0-9]+' }
  web:
    paths: ['apps/web/**']
    deploy:
      check: { call: 'curl -s https://example.com/version' }
tickets:
  adapter: builtin:github
docs:
  check: { call: 'ls docs' }
`;

/** A scratch repo root with a profile; returns the profile dir and the root. */
function project(profile = PROFILE): { dir: string; root: string } {
  const dir = profileDirWith({ "profile.yaml": profile });
  return { dir, root: dirname(dir) };
}

const skill = (root: string, name: string) => join(root, ".claude", "skills", name, "SKILL.md");
const readSkill = (root: string, name: string) => readFileSync(skill(root, name), "utf8");
const template = (root: string, name: string) => join(root, ".ouroboros", "skills", name, "SKILL.md");
const readTemplate = (root: string, name: string) => readFileSync(template(root, name), "utf8");
const statuses = (lines: { status: string; file: string }[]) => Object.fromEntries(lines.map((l) => [l.file, l.status]));

/** The text after the end marker: the maintained procedure. */
const procedureOf = (text: string) => text.slice(text.indexOf(END) + END.length);
const START_MARK = "<!-- ob:generated";

const PROCEDURE = `

## Run (agent path)

\`\`\`bash
./smoke.sh   # a hand-kept line, with trailing spaces
\`\`\`

## Gotchas

- <!-- not a marker --> the port is 8080\r
`;

/** Re-renders run-api after its slice changes, with a hand-kept procedure in its template. Returns the template body and the rendered file. */
function regenerate(): { body: string; text: string } {
  const { dir, root } = project();
  syncSkills({ dir });
  const file = template(root, "run-api");
  writeFileSync(file, readFileSync(file, "utf8").replace(/\n## Run \(agent path\)[\s\S]*$/, "") + PROCEDURE);
  setField("units.api.run.launch", "make serve", { dir });
  syncSkills({ dir });
  const t = readFileSync(file, "utf8");
  return { body: t.slice(t.indexOf("\n---\n", 4) + 5), text: readSkill(root, "run-api") };
}

afterEach(() => { delete process.env.OB_PROFILE_DIR; });

describe("ob skills sync", () => {
  it("writes each skill whose slice has a value, with a generated header and empty procedure headings", () => {
    const { dir, root } = project();
    const lines = syncSkills({ dir });
    const written = ["run-api", "deploy-api", "deploy-web", "tickets", "docs"].flatMap((n) => [`.ouroboros/skills/${n}/SKILL.md`, `.claude/skills/${n}/SKILL.md`]);
    expect(statuses(lines)).toEqual(Object.fromEntries(written.map((f) => [f, "written"])));
    expect(readTemplate(root, "run-api")).toMatch(/^---\nname: run-api\ndescription: Run, start[^\n]*\n---\n\n\n## Run \(agent path\)\n\n## Gotchas\n\n## Troubleshooting\n$/);
    expect(existsSync(skill(root, "run-web"))).toBe(false);
    expect(existsSync(skill(root, "check-api"))).toBe(false);
    expect(existsSync(skill(root, "observe-api"))).toBe(false);
    expect(existsSync(skill(root, "source-control"))).toBe(false);
    const run = readSkill(root, "run-api");
    expect(run).toMatch(/^---\nname: run-api\ndescription: Run, start, build[^\n]*api[^\n]*\n---\n/);
    expect(run).toContain("<!-- ob:generated from .ouroboros/profile.yaml units.api.run; ob skills sync rewrites this block -->\n| Fact | Value |");
    expect(run).toContain("| Launch | `make run` |");
    expect(run).toContain("| Ready URL | `http://localhost:8080/healthz` |");
    expect(run.endsWith(`${END}\n\n## Run (agent path)\n\n## Gotchas\n\n## Troubleshooting\n`)).toBe(true);
    expect(run).toContain("| Build | `make build \\| tee build.txt` |");
    expect(readSkill(root, "deploy-api")).toContain("| Expect | `v[0-9]+` |");
    expect(readSkill(root, "docs")).toContain("profile.yaml docs.check; ob skills sync rewrites this block -->\n| Fact | Value |\n| --- | --- |\n| Call | `ls docs` |\n" + END);
  });

  it("writes frontmatter YAML reads back with the name and description", async () => {
    const { parse } = await import("yaml");
    for (const spec of skillSpecs({ units: { a: { paths: ["**"], run: { launch: "x" }, deploy: { check: { call: "z" } }, observe: { logs: { check: { call: "w" } } } } }, "tickets.adapter": "builtin:github", "docs.check.call": "a", "source_control.check.call": "b" })) {
      const fm = header(spec).split("---\n")[1]!;
      const y = parse(fm) as { name: string; description: string };
      expect(y.name).toBe(spec.name);
      expect(y.description).toBe(spec.description);
    }
  });

  it("is unchanged on a second run", () => {
    const { dir } = project();
    syncSkills({ dir });
    expect(new Set(syncSkills({ dir }).map((l) => l.status))).toEqual(new Set(["unchanged"]));
  });

  it("re-rendering after a slice changes rewrites the header and keeps the template's body byte for byte", () => {
    const r = regenerate();
    expect(r.text).toContain("| Launch | `make serve` |");
    expect(procedureOf(r.text)).toBe(r.body);
    expect(r.body).toContain(PROCEDURE);
  });

  it("refuses a file with no template whose markers are damaged, naming it, and never writes it or a template", () => {
    const { dir, root } = project();
    syncSkills({ dir });
    rmSync(template(root, "run-api"));
    const good = readSkill(root, "run-api");
    const start = good.slice(good.indexOf("<!-- ob:generated"), good.indexOf("-->") + 3);
    const damaged: Record<string, string> = {
      "end missing": good.replace(END, ""),
      "start missing": good.replace(start, ""),
      "out of order": good.replace(start, "@@S").replace(END, start).replace("@@S", END),
      "duplicated": `${good}\n${END}\n`,
    };
    for (const [why, text] of Object.entries(damaged)) {
      writeFileSync(skill(root, "run-api"), text);
      const lines = syncSkills({ dir });
      const line = lines.find((l) => l.file === ".claude/skills/run-api/SKILL.md")!;
      expect(line.status, why).toBe("refused");
      expect(line.reason, why).toBeTruthy();
      expect(readSkill(root, "run-api"), why).toBe(text);
      expect(existsSync(template(root, "run-api")), why).toBe(false);
    }
  });

  it("--check catches a stale header and a missing file, and writes nothing", () => {
    const { dir, root } = project();
    process.env.OB_PROFILE_DIR = dir;
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
    expect(main(["skills", "sync"], io)).toBe(0);
    expect(main(["skills", "sync", "--check"], io)).toBe(0);
    const text = readSkill(root, "run-api").replace("`make run`", "`make old`");
    writeFileSync(skill(root, "run-api"), text);
    out.length = 0;
    expect(main(["skills", "sync", "--check"], io)).toBe(1);
    expect(out).toContain("stale  .claude/skills/run-api/SKILL.md");
    expect(readSkill(root, "run-api")).toBe(text);
    setField("units.api.observe.logs.check.call", "kubectl logs deploy/api", { dir });
    out.length = 0;
    expect(main(["skills", "sync", "--check"], io)).toBe(1);
    expect(out).toContain("missing  .ouroboros/skills/observe-api/SKILL.md");
    expect(out).toContain("missing  .claude/skills/observe-api/SKILL.md");
    expect(existsSync(skill(root, "observe-api"))).toBe(false);
    expect(existsSync(template(root, "observe-api"))).toBe(false);
  });

  it("adopts a hand-written skill: the header goes on top and its whole body is kept", () => {
    const { dir, root } = project();
    const body = "\nenv-spec has no process to start.\n\n## Build\n\n```bash\npnpm build\n```\n";
    mkdirSync(dirname(skill(root, "run-api")), { recursive: true });
    writeFileSync(skill(root, "run-api"), `---\nname: run-api\ndescription: Hand-written: build and drive api.\n---\n${body}`);
    const lines = syncSkills({ dir });
    expect(statuses(lines)[".claude/skills/run-api/SKILL.md"]).toBe("adopted");
    const text = readSkill(root, "run-api");
    expect(text.startsWith("---\nname: run-api\ndescription: \"Hand-written: build and drive api.\"\n---\n")).toBe(true);
    expect(procedureOf(text)).toBe(`\n${body}`);
    expect(readTemplate(root, "run-api")).toBe(`---\nname: run-api\ndescription: "Hand-written: build and drive api."\n---\n\n${body}`);
    expect(syncSkills({ dir }).find((l) => l.file.includes("run-api"))!.status).toBe("unchanged");
  });

  it("takes a skill's description from its template, and generates one only for a new template", () => {
    const { dir, root } = project();
    syncSkills({ dir });
    expect(readSkill(root, "run-api")).toMatch(/^---\nname: run-api\ndescription: Run, start/);
    writeFileSync(template(root, "run-api"), readTemplate(root, "run-api").replace(/^description: .*$/m, "description: Builds and drives the API through make"));
    expect(syncSkills({ dir }).find((l) => l.file === ".claude/skills/run-api/SKILL.md")!.status).toBe("updated");
    expect(readSkill(root, "run-api")).toContain("description: Builds and drives the API through make\n");
  });

  it("reports a skill whose slice is now empty, or whose unit is gone, and never deletes it", () => {
    const { dir, root } = project();
    syncSkills({ dir });
    const tickets = readSkill(root, "tickets");
    writeFileSync(join(dir, "profile.yaml"), PROFILE.replace("tickets:\n  adapter: builtin:github\n", "").replace(/  web:\n[\s\S]*?(?=tickets|docs)/, ""));
    const lines = syncSkills({ dir });
    expect(statuses(lines)[".claude/skills/tickets/SKILL.md"]).toBe("orphaned");
    expect(statuses(lines)[".claude/skills/deploy-web/SKILL.md"]).toBe("orphaned");
    expect(lines.find((l) => l.file.includes("deploy-web"))!.reason).toContain("web");
    expect(readSkill(root, "tickets")).toBe(tickets);
    expect(existsSync(skill(root, "deploy-web"))).toBe(true);
  });

  it("makes a hand-written check skill's template from it, and leaves the skill byte for byte", () => {
    const { dir, root } = project();
    const text = "---\nname: check-api\ndescription: Test and lint the api unit.\n---\n\n## Run the checks\n\n```bash\ngo test ./...   \n```\n";
    mkdirSync(dirname(skill(root, "check-api")), { recursive: true });
    writeFileSync(skill(root, "check-api"), text);
    const lines = syncSkills({ dir });
    expect(lines.filter((l) => l.file.includes("check-api"))).toEqual([
      { status: "written", file: ".ouroboros/skills/check-api/SKILL.md" },
      { status: "unchanged", file: ".claude/skills/check-api/SKILL.md" },
    ]);
    expect(readTemplate(root, "check-api")).toBe(text);
    expect(syncFails(lines)).toBe(false);
    expect(syncFails(syncSkills({ dir, check: true }))).toBe(false);
    expect(readSkill(root, "check-api")).toBe(text);
  });

  it("leaves a check skill generated before version 8, which still carries its block, and does not call it orphaned", () => {
    const { dir, root } = project();
    const text = `---\nname: check-api\ndescription: Test and lint the api unit.\n---\n\n<!-- ob:generated from .ouroboros/profile.yaml units.api.checks; ob skills sync rewrites this block -->\n| Check | Command | Targeted |\n| --- | --- | --- |\n| test | \`go test ./...\` | \`go test <path>\` |\n${END}\n\n## Run the checks\n`;
    mkdirSync(dirname(skill(root, "check-api")), { recursive: true });
    writeFileSync(skill(root, "check-api"), text);
    syncSkills({ dir });
    const lines = syncSkills({ dir });
    expect(lines.filter((l) => l.file.includes("check-api"))).toEqual([{ status: "unchanged", file: ".claude/skills/check-api/SKILL.md" }]);
    expect(lines.map((l) => l.status)).not.toContain("orphaned");
    expect(syncFails(lines)).toBe(false);
    expect(syncFails(syncSkills({ dir, check: true }))).toBe(false);
    expect(readSkill(root, "check-api")).toBe(text);
  });

  it("ob profile set re-renders every skill and prints what changed", () => {
    const { dir, root } = project();
    process.env.OB_PROFILE_DIR = dir;
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
    expect(main(["profile", "set", "units.api.run.launch", "make serve"], io)).toBe(0);
    expect(out).toContain("skill written  .claude/skills/run-api/SKILL.md");
    expect(out).toContain("skill written  .claude/skills/tickets/SKILL.md");
    expect(readSkill(root, "run-api")).toContain("`make serve`");
    out.length = 0;
    expect(main(["profile", "set", "units.api.run.launch", "make run"], io)).toBe(0);
    expect(out).toEqual([expect.stringContaining("units.api.run.launch"), "skill updated  .claude/skills/run-api/SKILL.md"]);
    writeFileSync(template(root, "tickets"), `${readTemplate(root, "tickets")}\nPull requests target {{profile:source_control.trunk}}.\n`);
    out.length = 0;
    expect(main(["profile", "set", "source_control.trunk", "dev"], io)).toBe(0);
    expect(out).toEqual([expect.stringContaining("source_control.trunk"), "skill updated  .claude/skills/tickets/SKILL.md"]);
    expect(readSkill(root, "tickets")).toContain("Pull requests target dev.");
    expect(err).toEqual([]);
  });

  it("a refusal during ob profile set warns, keeps the skill, and the set still succeeds", () => {
    const { dir, root } = project();
    process.env.OB_PROFILE_DIR = dir;
    syncSkills({ dir });
    const before = readSkill(root, "run-api");
    writeFileSync(template(root, "run-api"), `${readTemplate(root, "run-api")}\nUse {{profile:units.api.run.nope}}.\n`);
    const out: string[] = [];
    const err: string[] = [];
    expect(main(["profile", "set", "units.api.run.build", "make all"], { out: (s) => out.push(s), err: (s) => err.push(s) })).toBe(0);
    expect(err.join("\n")).toMatch(/warning: skill not synced: refused {2}\.claude\/skills\/run-api\/SKILL\.md .*units\.api\.run\.nope/);
    expect(readSkill(root, "run-api")).toBe(before);
    expect(readFileSync(join(dir, "profile.yaml"), "utf8")).toContain("make all");
  });
});

describe("ob skills sync, from templates (docs/ob/skill-templates.md)", () => {
  /** A project whose run-api and check-api templates hold the given lines. */
  function withTemplates(lines: string): { dir: string; root: string } {
    const p = project();
    setField("source_control.trunk", "main", { dir: p.dir });
    syncSkills({ dir: p.dir });
    writeFileSync(template(p.root, "run-api"), `${readTemplate(p.root, "run-api")}${lines}`);
    mkdirSync(dirname(template(p.root, "check-api")), { recursive: true });
    writeFileSync(template(p.root, "check-api"), `---\nname: check-api\ndescription: Test the api unit.\n---\n${lines}`);
    return p;
  }

  it("fills each placeholder: a setting, a unit's value and a list", () => {
    const { dir, root } = withTemplates("Trunk {{profile:source_control.trunk}}; launch `{{profile:units.api.run.launch}}`; needs {{profile:units.api.run.prerequisites}}; adapter {{profile:tickets.adapter}}.\n");
    const lines = syncSkills({ dir });
    expect(statuses(lines)[".claude/skills/check-api/SKILL.md"]).toBe("written");
    const want = "Trunk main; launch `make run`; needs go 1.23; adapter builtin:github.\n";
    expect(readSkill(root, "check-api")).toBe(`---\nname: check-api\ndescription: Test the api unit.\n---\n${want}`);
    expect(readSkill(root, "run-api").endsWith(want)).toBe(true);
    expect(readSkill(root, "run-api")).toContain("| Launch | `make run` |");
    expect(syncFails(syncSkills({ dir, check: true }))).toBe(false);
  });

  it("refuses a placeholder naming an unset path, a tree or a personal setting, keeps the old file, and fails --check", () => {
    for (const [path, why] of [["source_control.nope", "doesn't set"], ["units.api.run", "more than one value"], ["communication.reader", "personal setting"]] as const) {
      const { dir, root } = project();
      syncSkills({ dir });
      const before = readSkill(root, "run-api");
      writeFileSync(template(root, "run-api"), `${readTemplate(root, "run-api")}See {{profile:${path}}}.\n`);
      if (path === "communication.reader") setField(path, "an engineer", { dir });
      const line = syncSkills({ dir }).find((l) => l.file === ".claude/skills/run-api/SKILL.md")!;
      expect(line.status, path).toBe("refused");
      expect(line.reason, path).toContain(`{{profile:${path}}}`);
      expect(line.reason, path).toContain(why);
      expect(readSkill(root, "run-api"), path).toBe(before);
      expect(syncFails(syncSkills({ dir, check: true })), path).toBe(true);
    }
  });

  it("moves a skill written before templates over with the same bytes", () => {
    const { dir, root } = project();
    syncSkills({ dir });
    writeFileSync(template(root, "run-api"), readTemplate(root, "run-api") + PROCEDURE);
    syncSkills({ dir });
    const rendered = readSkill(root, "run-api");
    rmSync(template(root, "run-api"));
    const lines = syncSkills({ dir });
    expect(statuses(lines)[".ouroboros/skills/run-api/SKILL.md"]).toBe("written");
    expect(statuses(lines)[".claude/skills/run-api/SKILL.md"]).toBe("unchanged");
    expect(readSkill(root, "run-api")).toBe(rendered);
    expect(readTemplate(root, "run-api")).not.toContain(START_MARK);
  });
});

describe("ob skills sync, for the VMs the units claim (docs/hosted-envd-service/fit-size.md)", () => {
  const SPEC = `# the repo's env spec
services:
  api:
    build: { context: services/api }
    command: ["sh", "-c", "node env/keys.mjs /tmp/keys && exec node dist/bin/env-cloud.js --with-a-long-line-past-eighty-columns"]
    depends_on: [db]
  web:
    build: { context: apps/web, dockerfile: web.Dockerfile }
  db:
    image: postgres:16
x-env:
  version: 1
  project: shop
  build:
    web: { paths: ["apps/web/**"] }
`;
  const claimed = PROFILE.replace("  web:\n    paths: ['apps/web/**']\n", "  web:\n    paths: ['apps/web/**']\n    footprint:\n      runner: { cpus: 2, memory_gb: 6 }\n      builder: { memory_gb: 4, disk_gb: 25 }\n")
    .replace("    paths: ['services/api/**']\n", "    paths: ['services/api/**']\n    footprint:\n      runner: { memory_gb: 3, disk_gb: 30 }\n");

  it("writes the largest runner claim and each built service's builder claim into the spec, keeping its comments", () => {
    const { dir, root } = project(claimed);
    writeFileSync(join(root, "compose.env.yaml"), SPEC);
    expect(statuses(syncSkills({ dir }))["compose.env.yaml"]).toBe("updated");
    const text = readFileSync(join(root, "compose.env.yaml"), "utf8");
    // Only the claims change: every line of the services is as it was written.
    expect(text.slice(0, text.indexOf("x-env:"))).toBe(SPEC.slice(0, SPEC.indexOf("x-env:")));
    const spec = parse(text) as { "x-env": { runtime: unknown; build: Record<string, unknown> } };
    expect(spec["x-env"].runtime).toEqual({ resources: { cpus: 2, memory_gb: 6, disk_gb: 30 } });
    // web's Dockerfile is under web's paths; api's unit claims no builder.
    expect(spec["x-env"].build).toEqual({ web: { paths: ["apps/web/**"], resources: { memory_gb: 4, disk_gb: 25 } } });
    expect(statuses(syncSkills({ dir }))["compose.env.yaml"]).toBe("unchanged");
    expect(syncFails(syncSkills({ dir, check: true }))).toBe(false);
  });

  it("leaves the spec alone when no unit claims anything", () => {
    const { dir, root } = project();
    writeFileSync(join(root, "compose.env.yaml"), SPEC);
    expect(statuses(syncSkills({ dir }))["compose.env.yaml"]).toBeUndefined();
    expect(readFileSync(join(root, "compose.env.yaml"), "utf8")).toBe(SPEC);
  });

  it("takes a claim only as a whole number above zero", () => {
    const { dir } = project();
    setField("units.web.footprint.runner.memory_gb", "6", { dir });
    expect(() => setField("units.web.footprint.runner.memory_gb", "6.5", { dir })).toThrow(/expected integer/);
  });
});
