## Summary

Changes the greeting.

## Proof
<!-- ob-proof v2 {"version":2,"rows":[{"case":"greeting-prints","title":"ob hello prints the greeting and exits 0","component":"cli","change":"added","tier":"interface","mode":"deterministic","asserts":["SHOP-1"],"type":"output","before":{"run":"r-0000000a","verdict":"fail","commit":"1111111","summary":"Prints nothing, exit 1","on":"base"},"after":{"run":"r-0000000b","verdict":"pass","commit":"2222222","summary":"Prints hello, exit 0","target":"worktree"},"evidence":[{"kind":"log","label":"log","url":"https://github.com/acme/shop/pull/7#issuecomment-1","comment":"1","checks":"ok"}],"fingerprint":"{{FP}}"},{"case":"build-change","title":"A one-line change goes to a ready PR","component":"cli","change":"added","tier":"interface","mode":"agentic","asserts":["SHOP-2"],"type":"unproven","evidence":[],"deferred":{"checkpoint":"C2","level":"checkpoint"},"fingerprint":"{{FP}}"}],"reran":[{"component":"cli","passed":3,"failed":0}],"closes":["SHOP-1","SHOP-2"]} -->
**Not proven on the real interface:**
- A one-line change goes to a ready PR (its full run waits for checkpoint C2)

| What it proves | Before | After | Evidence |
| --- | --- | --- | --- |
| ob hello prints the greeting and exits 0 | Prints nothing, exit 1 | Prints hello, exit 0 | [log](https://github.com/acme/shop/pull/7#issuecomment-1) |
| A one-line change goes to a ready PR | none | deferred to C2 | none |

2 cases added. 3 existing cases of cli ran again and pass.

## How to read it

- Read src/a.ts.
