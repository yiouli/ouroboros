// Two designs the design reader's tests read, one in each format, in a repository of their own.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const SHOP_DESIGN = `# Shop: design

## Contents

- [Part 1](#part-1-review)

## Part 1: Review

### Summary

A shop with one cart.

### 1. Problem

People cannot buy.

### 2. Goals and non-goals

Sell things.

### 3. Solution

One cart per visitor.

#### Use case: buy an item

Add, then pay.

## Part 1.1: Cart

### Role

Holds items.

## Part 1.1.1: Cart totals

Adds the items up.

## Part 1.2: Checkout

Takes the payment.

## Part 2: Implementation

### 4. Components

#### 4.1 Packages

\`src/cart\` and \`src/pay\`.

### 5. Interfaces

#### 5.1 I1 Cart API

\`\`\`ts
## Not a heading
add(item)
\`\`\`

#### 5.2 I2 Payment \`charge\`

Charges once.

### 6. Cart state

A cart is empty, filled or paid.

#### 6.1 Phases

empty, filled, paid.

### 15. Build plan

| Increment | Scope | Depends on | Done when |
| --- | --- | --- | --- |
| 1. Cart | The cart | none | the cart suite passes |

## Part 3: Appendix

### A. Evidence

#### A.1 Prior art

Other shops.

#### A.2 Measurements

Ten carts a day.
`;

export const BILLING_DESIGN = `problem: |
  Invoices are late.
goals: |
  Bill on time.
requirements: |
  | Kind | Requirement |
  | --- | --- |
  | Functional | An invoice goes out monthly |
solution:
  design: |
    One ledger.[^why]

    ### Use case: bill a customer

    Read the ledger, send the invoice.

    [^why]: Because two ledgers disagree.
  subsystems:
    - name: Ledger
      design: |
        Append only.
      subsystems:
        - name: Entries
          design: |
            One row per charge.
    - name: Invoices
      design: |
        Monthly.
implementation: |
  ## Files

  \`src/billing/ledger.ts\`

  ## Invoice state

  An invoice is a draft or sent.

  ### Phases

  draft, sent.
overview: |
  A summary nobody cites.
name: Billing
`;

/** Writes both designs into a new temp folder and returns its root. */
export function designRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "ob-designs-"));
  for (const [rel, text] of Object.entries({ "docs/shop/design.md": SHOP_DESIGN, "docs/billing/design.yaml": BILLING_DESIGN })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
