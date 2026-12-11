import { describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDesign, designFields, loadDesign, renderDesign, writeRendered } from "../src/design.js";

const FX = join(import.meta.dirname, "fixtures", "design");
const THUMBS = join(FX, "thumbs", "design.yaml");
const GENERATED = ["review.md", "implementation.md", "appendix.md"] as const;

/** A fresh copy of the thumbs fixture with its generated docs written, so each test can break it. */
function topic(): string {
  const dir = mkdtempSync(join(tmpdir(), "ob-design-"));
  cpSync(join(FX, "thumbs"), dir, { recursive: true });
  writeRendered(join(dir, "design.yaml"));
  return dir;
}
const edit = (file: string, from: string | RegExp, to: string) => {
  const s = readFileSync(file, "utf8");
  const t = s.replace(from, to);
  if (t === s) throw new Error(`edit found nothing to change in ${file}`);
  writeFileSync(file, t);
};
const failing = (dir: string) => checkDesign(join(dir, "design.yaml")).filter((r) => !r.pass && !r.warn).map((r) => r.name);
const headings = (md: string, level: number) => md.split("\n").filter((l) => l.startsWith("#".repeat(level) + " ")).map((l) => l.slice(level + 1));
/** The earlier shape renders all three docs. */
const docs = () => renderDesign(loadDesign(THUMBS)) as Record<(typeof GENERATED)[number], string>;

describe("ob design render", () => {
  it("renders the fixture byte-identical to its goldens, every time", () => {
    const first = docs();
    for (const name of GENERATED) {
      const golden = join(FX, "golden", name);
      if (process.env.UPDATE_GOLDEN) writeFileSync(golden, first[name]);
      expect(first[name], name).toBe(readFileSync(golden, "utf8"));
      expect(docs()[name], name).toBe(first[name]);
    }
  });

  it("gives review.md the name, then exactly Overview, Problem, Goals, Requirements and Solution", () => {
    const { "review.md": review } = docs();
    expect(headings(review, 1)).toEqual(["Thumbnailer"]);
    expect(headings(review, 2)).toEqual(["Overview", "Problem", "Goals", "Requirements", "Solution"]);
    expect(review).not.toContain("interface ResizeJob");
  });

  it("nests each subsystem one heading below its parent, and shifts a field's own headings below it", () => {
    const { "review.md": review } = docs();
    expect(headings(review, 3)).toEqual(["Use case: upload a photo", "Resize worker"]);
    expect(headings(review, 4)).toEqual(["Format decoder"]);
    expect(headings(review, 5)).toEqual(["Why bytes"]);
    expect(review.indexOf("#### Format decoder")).toBeGreaterThan(review.indexOf("### Resize worker"));
  });

  it("puts implementation in its own doc", () => {
    const { "implementation.md": impl } = docs();
    expect(headings(impl, 1)).toEqual(["Thumbnailer: implementation"]);
    expect(impl).toContain("interface ResizeJob");
    expect(impl).toContain("| 2. Worker |");
  });

  it("numbers footnotes in reading order, keeps same-named labels of two fields apart, and collects them in appendix.md", () => {
    const { "review.md": review, "implementation.md": impl, "appendix.md": appx } = docs();
    expect(review).toContain("inside the upload.[[1]](appendix.md#1-queue)");
    expect(review).toContain("for the sizes.[[2]](appendix.md#2-queue)");
    expect(review).toContain("three sizes.[[3]](appendix.md#3-lib)");
    expect(impl).toContain("then parked.[[4]](appendix.md#4-retries)");
    for (const md of [review, impl]) expect(md).not.toMatch(/^\[\^/m);
    expect(headings(appx, 1)).toEqual(["Thumbnailer: appendix"]);
    expect(headings(appx, 2)).toEqual(["Problem", "Solution", "Solution › Resize worker", "Implementation"]);
    expect(headings(appx, 3)).toEqual(["1. queue", "2. queue", "3. lib", "4. retries"]);
    expect(appx).toContain("Measured on the current upload");
    expect(appx).toContain("libvips decodes HEIC as well as JPEG and PNG.\nIt also keeps memory flat on large photos.\n\nA second paragraph of the same footnote.");
    expect(appx).toContain("](review.md#resize-worker)");
    expect(appx).toContain("](implementation.md#thumbnailer-implementation)");
  });

  it("says so when no field cites a footnote", () => {
    const dir = topic();
    const src = readFileSync(join(dir, "design.yaml"), "utf8").replace(/\[\^\w+\]/g, "").replace(/^\s*\[\^\w+\]:.*$/gm, "");
    writeFileSync(join(dir, "design.yaml"), src);
    expect(renderDesign(loadDesign(join(dir, "design.yaml")))["appendix.md"] ?? "").toContain("This design cites no references.");
  });

  it("marks every generated doc as generated and links the other two", () => {
    const d = docs();
    for (const name of GENERATED) {
      expect(d[name].startsWith("<!-- Generated from design.yaml by ob design render. Edit the source, not this file. -->")).toBe(true);
      for (const other of GENERATED.filter((n) => n !== name)) expect(d[name]).toContain(`](${other})`);
    }
  });

  it("renders a partial source, so the writer can render between steps", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-design-"));
    cpSync(join(FX, "partial"), dir, { recursive: true });
    expect(writeRendered(join(dir, "design.yaml"))).toEqual([...GENERATED]);
    const review = readFileSync(join(dir, "review.md"), "utf8");
    expect(headings(review, 2)).toEqual(["Problem", "Goals"]);
    expect(failing(dir)).toContain("schema");
  });
});

describe("ob design check", () => {
  it("passes the fixture", () => {
    expect(failing(topic())).toEqual([]);
  });

  const broken: [string, string, (dir: string) => void][] = [
    ["schema", "a missing field", (d) => edit(join(d, "design.yaml"), /^name: .*\n/m, "")],
    ["schema", "an unknown key", (d) => edit(join(d, "design.yaml"), /^name: /m, "decisions: |\n  C1\nname: ")],
    ["schema", "a subsystem without a name", (d) => edit(join(d, "design.yaml"), "        - name: Format decoder\n          design:", "        - design:")],
    ["footnotes", "a citation with no definition", (d) => edit(join(d, "design.yaml"), "  [^retries]: Five covers", "  Five covers")],
    ["footnotes", "a definition nobody cites", (d) => edit(join(d, "design.yaml"), "then parked.[^retries]", "then parked.")],
    ["fresh", "a hand edit of review.md", (d) => edit(join(d, "review.md"), "## Goals", "## Goals and more")],
    ["timeless", "a year", (d) => edit(join(d, "design.yaml"), "  A shop owner photographs", "  As of 2026, a shop owner photographs")],
    ["prior art", "a reference doc's name", (d) => edit(join(d, "design.yaml"), "  A shop owner photographs", "  Unlike old-cron-script, a shop owner photographs")],
    ["diagrams", "an unknown diagram type", (d) => edit(join(d, "design.yaml"), "    flowchart LR\n", "    flowchrt LR\n")],
    ["build plan", "an increment that depends on a later one", (d) => edit(join(d, "design.yaml"), "| The queue and the upload's enqueue | none |", "| The queue and the upload's enqueue | 2 |")],
    ["build plan", "no build plan table", (d) => edit(join(d, "design.yaml"), "  | Increment | Scope |", "  | Step | Scope |")],
  ];
  for (const [name, what, breakIt] of broken) {
    it(`fails "${name}" on a copy broken with ${what}`, () => {
      const dir = topic();
      breakIt(dir);
      if (name !== "fresh") writeRendered(join(dir, "design.yaml"));
      expect(failing(dir)).toContain(name);
    });
  }

  it("exempts footnote definitions from the wording checks", () => {
    const dir = topic();
    edit(join(dir, "design.yaml"), "[^retries]: Five covers", "[^retries]: As of 2026, five covers; unlike old-cron-script,");
    writeRendered(join(dir, "design.yaml"));
    expect(failing(dir)).toEqual([]);
  });

  it("warns, without failing, on judgment words in Done when and change wording", () => {
    const dir = topic();
    edit(join(dir, "design.yaml"), "| Three sizes exist for each fixture photo |", "| Resizing works |");
    edit(join(dir, "design.yaml"), "  The key idea is", "  This no longer uses the request. The key idea is");
    writeRendered(join(dir, "design.yaml"));
    const results = checkDesign(join(dir, "design.yaml"));
    expect(results.filter((r) => r.warn).map((r) => r.name).sort()).toEqual(["build plan wording", "change wording"]);
    expect(results.filter((r) => !r.pass && !r.warn)).toEqual([]);
  });

  it("holds no size: a review.md past 1,200 words outside fences and tables gets no size row", () => {
    const dir = topic();
    edit(join(dir, "design.yaml"), "The upload adds a resize job and returns.", `The upload adds a resize job and returns. ${"Words that pad the review. ".repeat(260)}`);
    writeRendered(join(dir, "design.yaml"));
    const results = checkDesign(join(dir, "design.yaml"));
    expect(results.find((r) => r.name === "size")).toBeUndefined();
    expect(results.filter((r) => !r.pass && !r.warn)).toEqual([]);
  });

  it("runs ob's rule check on review.md: ok wording when clean, a wording warning with the hits otherwise", () => {
    const clean = topic();
    expect(checkDesign(join(clean, "design.yaml")).find((r) => r.name === "wording")).toMatchObject({ pass: true });
    const dir = topic();
    edit(join(dir, "design.yaml"), "The upload adds a resize job and returns.", "The upload adds a resize job and returns. Row 6.2 says the worker comes first.");
    writeRendered(join(dir, "design.yaml"));
    const results = checkDesign(join(dir, "design.yaml"));
    const wording = results.find((r) => r.name === "wording");
    expect(wording?.warn).toBe(true);
    expect(wording?.detail).toContain("pointer");
    expect(results.filter((r) => !r.pass && !r.warn)).toEqual([]);
  });
});


describe("ob design on a two-field source", () => {
  // details and implementation only: render writes implementation.md, review.md is the design writer's.
  const LAMP = join(FX, "lamp");
  /** The lamp area in a fresh repository, rendered, with a review.md as the writer leaves it. */
  const lamp = (): string => {
    const root = mkdtempSync(join(tmpdir(), "ob-design-lamp-"));
    const dir = join(root, "docs", "lamp");
    cpSync(LAMP, dir, { recursive: true });
    writeRendered(join(dir, "design.yaml"));
    writeFileSync(join(dir, "review.md"), "# Reading lamp\n\nWritten by the design writer.\n");
    return dir;
  };

  it("runs ob's rule check on the writer's review.md and holds no size", () => {
    const dir = lamp();
    expect(checkDesign(join(dir, "design.yaml")).find((r) => r.name === "wording")).toMatchObject({ pass: true });
    writeFileSync(join(dir, "review.md"), readFileSync(join(dir, "review.md"), "utf8") + `\nRow 6.2 says the lamp dims first. ${"Words that pad the review. ".repeat(260)}\n`);
    const results = checkDesign(join(dir, "design.yaml"));
    expect(results.find((r) => r.name === "wording")).toMatchObject({ warn: true });
    expect(results.find((r) => r.name === "wording")?.detail).toContain("pointer");
    expect(results.find((r) => r.name === "size")).toBeUndefined();
  });

  it("renders implementation.md alone, under a header that links back to review.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-design-lamp-"));
    cpSync(LAMP, dir, { recursive: true });
    expect(writeRendered(join(dir, "design.yaml"))).toEqual(["implementation.md"]);
    expect(existsSync(join(dir, "review.md"))).toBe(false);
    expect(existsSync(join(dir, "appendix.md"))).toBe(false);
    const impl = readFileSync(join(dir, "implementation.md"), "utf8");
    const golden = join(FX, "golden-two-field", "implementation.md");
    if (process.env.UPDATE_GOLDEN) writeFileSync(golden, impl);
    expect(impl).toBe(readFileSync(golden, "utf8"));
    expect(impl.startsWith("<!-- Generated from design.yaml by ob design render. Edit the source, not this file. -->")).toBe(true);
    expect(impl).toContain("[Review](review.md)");
    expect(impl).not.toContain("appendix.md");
    expect(headings(impl, 2)).toEqual(["Interfaces", "Build plan"]);
  });

  it("keeps footnotes in the field, for GitHub to render", () => {
    const impl = renderDesign(loadDesign(join(LAMP, "design.yaml")))["implementation.md"]!;
    expect(impl).toContain("keeps the last target.[^miss]");
    expect(impl).toContain("[^miss]: The sensor drops about one reading in a thousand.");
  });

  it("passes the check, with no size check, whatever review.md says", () => {
    const dir = lamp();
    writeFileSync(join(dir, "review.md"), "Anything the writer wrote.\n");
    const results = checkDesign(join(dir, "design.yaml"));
    expect(results.filter((r) => !r.pass && !r.warn)).toEqual([]);
    expect(results.map((r) => r.name)).not.toContain("size");
    expect(results.map((r) => r.name)).toEqual(expect.arrayContaining(["schema", "fresh", "footnotes", "timeless", "prior art", "diagrams", "build plan"]));
  });

  it("fails schema on a source that mixes the two shapes", () => {
    const results = checkDesign(join(FX, "mixed", "design.yaml"));
    const schema = results.find((r) => r.name === "schema");
    expect(schema?.pass).toBe(false);
    expect(schema?.detail).toContain("name");
    expect(schema?.detail).toContain("overview");
  });

  const broken: [string, string, (dir: string) => void][] = [
    ["schema", "details that isn't Markdown", (d) => edit(join(d, "design.yaml"), /^details: \|\n(  .*\n|\n)*/m, "details:\n  - one\n")],
    ["fresh", "a hand edit of implementation.md", (d) => edit(join(d, "implementation.md"), "## Interfaces", "## Interfaces and more")],
    ["footnotes", "a citation with no definition", (d) => edit(join(d, "design.yaml"), "  [^miss]: The sensor", "  The sensor")],
    ["timeless", "a year", (d) => edit(join(d, "design.yaml"), "  A reading lamp", "  As of 2026, a reading lamp")],
    ["diagrams", "an unknown diagram type", (d) => edit(join(d, "design.yaml"), "  flowchart LR\n", "  flowchrt LR\n")],
    ["build plan", "an increment that depends on a later one", (d) => edit(join(d, "design.yaml"), "| The sensor reader | none |", "| The sensor reader | 2 |")],
  ];
  for (const [name, what, breakIt] of broken) {
    it(`fails "${name}" on a copy broken with ${what}`, () => {
      const dir = lamp();
      breakIt(dir);
      if (name !== "fresh") writeRendered(join(dir, "design.yaml"));
      expect(failing(dir)).toContain(name);
    });
  }

  it("gives the context store's reader details as one field placed Details", () => {
    const fs = designFields(loadDesign(join(LAMP, "design.yaml")).src);
    expect(fs.map((f) => [f.key, f.place])).toEqual([["details", "Details"], ["implementation", "Implementation"]]);
  });

});
