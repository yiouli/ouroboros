// The tiny shop's project context, as the area docs/shop/: a design of the cart, a path map that
// sends src/cart.js to the part that states how a total is computed, and record files whose rows
// cite that part: the requirement the seeded bug breaks (CART-2, uncovered) beside one tested row
// and one excluded row. The hashes are the parts' and rows' own.
import { decisionFiles, json, requirementsDoc, verificationDoc } from "./area.mjs";

export const SHOP_DESIGN = `# Shop: design

## Part 1: Review

### 1. Problem

People buy several of one item in one go, and the shop has to charge for each of them.

### 2. Goals and non-goals

| Goal | Need |
| --- | --- |
| G1 | **A total is what the customer owes.** Every item in the cart is charged once. |

Non-goals: taxes and currencies other than the shop's own.

### 3. Solution

A cart is a list of lines, and the \`cart-total\` command prints what it costs (G1).

## Part 1.1: Cart totals

A line holds a \`price\` and a \`qty\`. A line costs its price times its quantity, and a line with no
quantity counts once. The cart's total is the sum of its lines (G1).

A cart holds at most 50 lines.

## Part 2: Implementation

### 4. Files

| File | Role |
| --- | --- |
| \`src/cart.js\` | \`total(items)\`, the sum of the lines |
| \`bin/cart-total.js\` | Reads a cart file and prints its total |

### 5. Build plan

| Increment | Scope | Depends on | Done when |
| --- | --- | --- | --- |
| 1. Totals | \`total\` and the command | none | \`node --test test/cart.test.js\` passes |
`;

export const SHOP_CONTEXT = {
  "docs/shop/design.md": SHOP_DESIGN,
  "docs/shop/paths.json": json({ schema: "ouroboros/paths@1", area: "shop", paths: [
    { glob: "src/cart.js", parts: ["solution / Cart totals", "implementation / Files"] },
    { glob: "bin/**", parts: ["solution"] },
  ] }),
  "docs/shop/requirements.json": json(requirementsDoc("shop", [
    { id: "CART-1", kind: "behavior", title: "cart-total prints the sum of a cart's prices", sources: [{ kind: "design-doc", ref: "solution", hash: "ece814ff3858139c" }] },
    { id: "CART-2", kind: "behavior", title: "A line costs its price times its qty", sources: [{ kind: "design-doc", ref: "solution / Cart totals", hash: "8d8b6cca9ff6bf80" }] },
    { id: "CART-3", kind: "behavior", title: "A cart over 50 lines is refused", sources: [{ kind: "design-doc", ref: "solution / Cart totals", hash: "8d8b6cca9ff6bf80" }] },
  ])),
  "docs/shop/verification.json": json(verificationDoc("shop", [
    { id: "CART-1", asserts: [{ requirement: "CART-1", hash: "dabadd2f4da596d0" }], test: "test/cart.test.js", tier: "ui-only", walkable: false, walkableReason: "a CLI total, checked by its unit test", origin: { source: "inventory" },
      grade: { verdict: "SUFFICIENT", defects: [], by: "z-verification-claim-grade", at: "2026-10-01" }, run: { status: "pass", at: "2026-10-01" } },
  ])),
  ...decisionFiles("shop", [
    { id: "D-1", kind: "exclusion", text: "Line limit", reason: "No cart comes near 50 lines; revisit with bulk orders", decidedBy: "dana", decidedOn: "2026-10-01", expires: "2999-01-01", appliesTo: [{ requirement: "CART-3" }] },
  ]),
};
