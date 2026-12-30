# cert-manager-7895: an expired certificate still shows Ready=True

A user's certificate expired while its renewal was stuck, and `kubectl get certificate` went on saying `True`. The issue asks that the
status show the real situation as soon as the certificate expires. The rule that an expired certificate is not ready was already in the
code. Nothing ran it at the expiry, because the controller looks at a Certificate only when something in the cluster changes.

## How people judged the real change

The change is [#8529](https://github.com/cert-manager/cert-manager/pull/8529), opened in February 2026 and merged in November, after 41
review comments. After each look at a Certificate the controller now sets a timer for one second after its expiry.

- **Review.** A maintainer tried the first version in a real cluster, by deleting the issuer of a one hour certificate, and
  [the certificate stayed ready](https://github.com/cert-manager/cert-manager/pull/8529#issuecomment-4149035813). Later reviews
  found a wait that [overflows for the year 9999](https://github.com/cert-manager/cert-manager/pull/8529#discussion_r3913714227) and makes the controller spin, a comparison that
  [disagrees with the readiness rule](https://github.com/cert-manager/cert-manager/pull/8529#discussion_r3913714420) at the expiry second,
  [a gap](https://github.com/cert-manager/cert-manager/pull/8529#discussion_r4470049093) when the clock passes the expiry during a check, and
  [timers left behind](https://github.com/cert-manager/cert-manager/pull/8529#discussion_r3953654196) by deleted Certificates.
- **Tests.** The first test [passed without the fix](https://github.com/cert-manager/cert-manager/pull/8529#discussion_r3913714609). The merged ones let a clock pass the
  expiry, once in a unit test and once against a real API server with nothing else changing.
- **CI.** Unit and integration tests (`make-test`), linters and generated files (`make-verify`), and end-to-end tests in kind.
- **Proof.** The integration test fails without the fix, and a maintainer [let a ten minute certificate expire in kind](https://github.com/cert-manager/cert-manager/pull/8529#issuecomment-5577874548).
- **Other attempts.** All four took the same approach. [#8740](https://github.com/cert-manager/cert-manager/pull/8740), [#9044](https://github.com/cert-manager/cert-manager/pull/9044) and
  [#9209](https://github.com/cert-manager/cert-manager/pull/9209) were closed only as duplicates. [#9260](https://github.com/cert-manager/cert-manager/pull/9260) brought the integration test and
  a timer apart from the one that polls the ACME server for renewal advice (ARI), and was folded into #8529. #9044 used that
  same timer for the expiry, so one would have cancelled the other.
- **Later fixes.** None to this behaviour as of 2026-12-29. It shipped in v1.22.0.

## How the case is verified

`files/checks.py` starts etcd and the Kubernetes API server at the versions the project's integration tests pin, builds the change's own
controller, and runs it as a program on the real clock. It writes Secrets with certificates that expire within the minute and
Certificates that name an issuer that doesn't exist, then only reads the status. It names nothing inside the project, so
there is no adapter, and it doesn't matter how a change gets the controller to look again.

- **Asked:** the status changes within a minute of the expiry, not before it, and follows a renewed certificate.
- **Expected:** within ten seconds, and after the controller was killed and started again. With only the readiness controller running, its own metrics count how often it
  checks Certificates at rest, and how many goroutines are left after 200 Certificates are deleted. For ARI, a small ACME server
  counts the polls while another certificate expires.
- The project's unit and integration tests for certificates run as the change leaves them, because those at the base reach into private
  fields that a good change may alter. A failed run is repeated once. golangci-lint reads the packages the change touches.
- Two points are read in the diff. The gap at the expiry second lasts microseconds, so no run can hit it steadily.

## Left out

- One timer for both the expiry and ARI, and timers without a goroutine each: a maintainer named both as follow-ups.
- Whether an unready Certificate gets a timer: reviewers asked for that check, then dropped it.
- The exact second after the expiry, the size of the tests, spelling and the wording of comments and of the commit.
- Marking a Certificate as not ready when its renewal is overdue, which a comment on the issue suggested. The project did not do it.
- The end-to-end tests, which need a Docker daemon, and the checks of generated files and licenses, which this change can't affect.
