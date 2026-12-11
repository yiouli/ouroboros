## Summary

Changes the greeting.

## Proof
<!-- ob-proof v2 {"version":2,"rows":[{"case":"greeting-prints","title":"ob hello prints the greeting and exits 0","component":"cli","change":"added","tier":"interface","mode":"deterministic","asserts":["SHOP-1"],"type":"output","after":{"run":"r-0000000b","verdict":"pass","commit":"2222222","summary":"Prints hello, exit 0","target":"worktree"},"evidence":[{"kind":"log","label":"log","url":"https://github.com/acme/shop/pull/7#issuecomment-1","comment":"1","checks":"ok"}],"fingerprint":"{{FP}}"}],"reran":[{"component":"cli","passed":3,"failed":0}],"closes":["SHOP-1"]} -->
| What it proves | Before | After | Evidence |
| --- | --- | --- | --- |
| ob hello prints the greeting and exits 0 | none | Prints hello, exit 0 | [log](https://github.com/acme/shop/pull/7#issuecomment-1) |

1 case added. 3 existing cases of cli ran again and pass.

## How to read it

- Read src/a.ts.
