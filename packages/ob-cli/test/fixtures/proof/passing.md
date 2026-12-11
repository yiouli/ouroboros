## Summary

Changes the greeting.

## Proof
<!-- ob-proof v1 {"version":1,"rows":[{"claim":"ob prints the greeting and exits 0","interface":"cli","visible":true,"type":"output","artifact":"https://github.com/acme/shop/pull/7#issuecomment-1","excerpt":"$ ob hello\nhello\nexit 0","fingerprint":"{{FP}}"},{"claim":"The greeting is cached for a minute","interface":"cli","visible":false,"type":"asserted","artifact":"https://github.com/acme/shop/actions/runs/1","fingerprint":"{{FP}}"},{"claim":"The greeting is posted in Slack","interface":"slack-bot","visible":true,"type":"unproven","blocker":{"kind":"secret","detail":"the session transcript held a token"},"fingerprint":"{{FP}}"}]} -->
**Not proven on the real interface:**
- The greeting is posted in Slack (secret: the session transcript held a token)

| Claim | Proof | Evidence |
| --- | --- | --- |
| ob prints the greeting and exits 0 | output | [output](https://github.com/acme/shop/pull/7#issuecomment-1) |
| The greeting is cached for a minute | asserted | [tests](https://github.com/acme/shop/actions/runs/1) |
| The greeting is posted in Slack | unproven | none |

<details><summary>ob prints the greeting and exits 0</summary>

```
$ ob hello
hello
exit 0
```
</details>

## Test plan

- pnpm test
