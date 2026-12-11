// The design reader: the parts of a design in either format, address resolution and the text hash.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashText, parseDesign, readDesign, resolvePart, type Part } from "../../src/graph/design.ts";
import { BILLING_DESIGN, designRepo, SHOP_DESIGN } from "./designs.ts";

const addresses = (parts: Part[]) => parts.map((p) => p.address.join(" / "));
const live = (r: ReturnType<typeof resolvePart>): Part => { if ("dead" in r) throw new Error(`dead: ${r.candidates.join(", ")}`); return r; };

describe("readDesign on a single-file design.md", () => {
  const root = designRepo();
  const parts = readDesign("docs/shop/design.md", root);

  it("names the parts of the Part 1, 1.N, 2, 3 skeleton", () => {
    expect(addresses(parts)).toEqual([
      "Contents",
      "Summary", "problem", "goals", "solution", "solution / Use case: buy an item",
      "solution / Cart", "solution / Cart / Role", "solution / Cart / Cart totals", "solution / Checkout",
      "implementation", "implementation / Components", "implementation / Components / Packages",
      "implementation / Interfaces", "implementation / Interfaces / I1 Cart API", "implementation / Interfaces / I2 Payment charge",
      "implementation / Cart state", "implementation / Cart state / Phases", "implementation / Build plan",
      "appendix", "appendix / Evidence", "appendix / Evidence / Prior art", "appendix / Evidence / Measurements",
    ]);
  });
  it("gives each part its file, its line and the text down to the next heading of its level or higher", () => {
    const state = live(resolvePart(parts, "implementation / Cart state"));
    expect(state.file).toBe("docs/shop/design.md");
    expect(SHOP_DESIGN.split("\n")[state.line - 1]).toBe("### 6. Cart state");
    expect(state.text).toBe("### 6. Cart state\n\nA cart is empty, filled or paid.\n\n#### 6.1 Phases\n\nempty, filled, paid.");
    expect(state.hash).toBe(hashText(state.text));
  });
  it("keeps a subsystem's own subsystem out of its text", () => {
    expect(live(resolvePart(parts, "solution / Cart")).text).not.toContain("Adds the items up");
    expect(live(resolvePart(parts, "solution / Cart / Cart totals")).text).toContain("Adds the items up");
  });
  it("never reads a heading inside a code fence", () => {
    expect(addresses(parts)).not.toContain("implementation / Interfaces / I1 Cart API / Not a heading");
    expect(live(resolvePart(parts, "implementation / Interfaces / I1 Cart API")).text).toContain("## Not a heading");
  });
  it("gives a doc with no Part 1: Review heading one top part per second-level heading", () => {
    const plain = parseDesign("docs/x/design.md", "# X\n\n## Why\n\nBecause.\n\n### Detail\n\nMore.\n\n## How\n\nLike so.\n");
    expect(addresses(plain)).toEqual(["Why", "Why / Detail", "How"]);
  });
});

describe("readDesign on a design source", () => {
  const root = designRepo();
  const parts = readDesign("docs/billing/design.yaml", root);

  it("names each field and each subsystem as deep as the source nests, and never the overview or the name", () => {
    expect(addresses(parts)).toEqual([
      "problem", "goals", "requirements",
      "solution", "solution / Use case: bill a customer", "solution / Ledger", "solution / Ledger / Entries", "solution / Invoices",
      "implementation", "implementation / Files", "implementation / Invoice state", "implementation / Invoice state / Phases",
    ]);
  });
  it("gives a field its whole text, a heading its section, and a line in the source", () => {
    expect(live(resolvePart(parts, "problem")).text).toBe("Invoices are late.");
    expect(live(resolvePart(parts, "implementation / Invoice state")).text).toBe("## Invoice state\n\nAn invoice is a draft or sent.\n\n### Phases\n\ndraft, sent.");
    const phases = live(resolvePart(parts, "implementation / invoice state / phases"));
    expect(BILLING_DESIGN.split("\n")[phases.line - 1]?.trim()).toBe("### Phases");
  });
  it("leaves footnote definitions out of the text", () => {
    const solution = live(resolvePart(parts, "solution"));
    expect(solution.text).toContain("One ledger.[^why]");
    expect(solution.text).not.toContain("two ledgers disagree");
  });
});

describe("resolvePart", () => {
  const parts = parseDesign("docs/shop/design.md", SHOP_DESIGN);

  it("ignores case, runs of spaces, backticks and a leading number or appendix letter", () => {
    for (const a of ["implementation / Interfaces / I2 Payment charge", "IMPLEMENTATION  /  5. interfaces / 5.2   I2 payment `charge`", "implementation / 12. Interfaces / i2 Payment Charge"]) {
      expect(live(resolvePart(parts, a)).address).toEqual(["implementation", "Interfaces", "I2 Payment charge"]);
    }
    expect(live(resolvePart(parts, "appendix / A. Evidence / A.2 Measurements")).address).toEqual(["appendix", "Evidence", "Measurements"]);
  });
  it("keeps a name that ends in a hash sign, and drops a closing run of them", () => {
    const p = parseDesign("docs/x/design.md", "## Calling C#\n\nText.\n\n## Closed ##\n\nText.\n");
    expect(p.map((x) => x.address)).toEqual([["Calling C#"], ["Closed"]]);
  });
  it("splits segments only on a slash with a space on each side", () => {
    const p = parseDesign("docs/x/design.md", "## Read/write split\n\nText.\n");
    expect(live(resolvePart(p, "read/write split")).address).toEqual(["Read/write split"]);
  });
  it("answers a name that is gone with a dead address and the nearest candidates", () => {
    const r = resolvePart(parts, "implementation / Cart state / Stages");
    expect(r).toEqual({ dead: true, candidates: ["implementation / Cart state / Phases"] });
    const moved = resolvePart(parts, "solution / Phases");
    expect("dead" in moved && moved.candidates).toContain("implementation / Cart state / Phases");
  });
  it("answers two matching siblings with a dead address that names both", () => {
    const twice = parseDesign("docs/x/design.md", "## State\n\n### 1. Phases\n\nOne.\n\n### 2. `phases`\n\nTwo.\n");
    const r = resolvePart(twice, "State / Phases");
    expect(r).toEqual({ dead: true, candidates: ["State / Phases (docs/x/design.md:3)", "State / phases (docs/x/design.md:7)"] });
  });
});

describe("hashText", () => {
  it("is the first 16 hex characters of the SHA-256 of the normalized text", () => {
    expect(hashText("a\nb")).toBe(createHash("sha256").update("a\nb").digest("hex").slice(0, 16));
    expect(hashText("a\nb")).toMatch(/^[0-9a-f]{16}$/);
  });
  it("ignores line-end style, trailing spaces and blank lines at both ends", () => {
    expect(hashText("\n\n  \na  \r\nb\t\n\n")).toBe(hashText("a\nb"));
    expect(hashText("a\rb")).toBe(hashText("a\nb"));
  });
  it("keeps leading spaces and inner blank lines", () => {
    expect(hashText("  a\nb")).not.toBe(hashText("a\nb"));
    expect(hashText("a\n\nb")).not.toBe(hashText("a\nb"));
  });
});
