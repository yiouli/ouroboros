## Summary

Changes the greeting.

## Proof
<!-- ob-proof v2 {"version":2,"rows":[{"case":"greeting-prints","title":"ob hello prints the greeting and exits 0","component":"cli","change":"added","tier":"interface","mode":"deterministic","asserts":["SHOP-1"],"type":"output","before":{"run":"r-0000000a","verdict":"fail","commit":"1111111","summary":"Prints nothing, exit 1","on":"base"},"after":{"run":"r-0000000b","verdict":"pass","commit":"2222222","summary":"Prints hello, exit 0","target":"worktree"},"evidence":[{"kind":"log","label":"log","url":"https://github.com/acme/shop/pull/7#issuecomment-1","comment":"1","checks":"ok"}],"fingerprint":"{{FP}}"},{"case":"greeting-cached","title":"The greeting is cached for a minute","component":"cli","change":"changed","tier":"logic","mode":"deterministic","asserts":["SHOP-1"],"type":"asserted","before":{"run":"r-0000000c","verdict":"fail","commit":"1111111","summary":"Reads the file twice","on":"broken","how":"the cache turned off"},"after":{"run":"r-0000000d","verdict":"pass","commit":"2222222","summary":"Reads the file once","target":"worktree"},"evidence":[{"kind":"log","label":"test run","url":"https://github.com/acme/shop/pull/7#issuecomment-2","comment":"2","checks":"ok"}],"fingerprint":"{{FP}}"}],"reran":[{"component":"cli","passed":3,"failed":0}],"closes":["SHOP-1"]} -->
**Not proven on the real interface:**
- The greeting is cached for a minute (no blocker; proven at the logic tier)

| What it proves | Before | After | Evidence |
| --- | --- | --- | --- |
| ob hello prints the greeting and exits 0 | Prints nothing, exit 1 | Prints hello, exit 0 | [log](https://github.com/acme/shop/pull/7#issuecomment-1) |
| The greeting is cached for a minute | Reads the file twice | Reads the file once | [test run](https://github.com/acme/shop/pull/7#issuecomment-2), logic tier |

1 case added, 1 changed. 3 existing cases of cli ran again and pass.

## How to read it

- Read src/a.ts.
