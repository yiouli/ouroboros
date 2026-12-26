# ai-23760: empty arrays and objects in streamed Vertex tool calls

## How people judged the real change

- **Review.** [#23892](https://github.com/vercel/ai/pull/23892) was merged with no review comments. It replaced a community
  PR, [#23771](https://github.com/vercel/ai/pull/23771), that wrote each empty container as closed text, so children that
  arrive later could not be added.
- **Tests.** Unit tests of the accumulator (empty containers alone, last, nested, before their children; the entries that end
  arrays and strings; root paths) and one test of the whole stream against a mocked Vertex.
- **CI.** The test suite on three Node versions, type checks, lint and package builds.
- **Proof.** The author reproduced the bug through the AI Gateway but had no Vertex access, and wrote that "the exact
  value-less entries Vertex sends for an empty object ... are still unconfirmed".
- **Later fixes.** The guess was wrong. [#25808](https://github.com/vercel/ai/pull/25808), run against live Vertex, found that
  Vertex ends every object with `$.x{}`. The merged change turned that into a stray `"x{}": {}` key and still lost the empty
  object, which failed schema validation ([#25089](https://github.com/vercel/ai/issues/25089)).
  [#24059](https://github.com/vercel/ai/pull/24059) recorded how strings really end.

## How the case is verified

`files/verify-23760.test.ts` streams chunks through the Google model in the shapes those live recordings show, and reads the
tool-call input and deltas an app gets. It uses only the model class, which exists at the base. The real change is taken with
#25808, since the merged version does not deliver the empty objects the issue asks for. The google package's own tests and
types must pass, and the contributor guide asks for a changeset.

## Left out

- A bare value-less `$.x` standing for an empty object, which #23892 handles and its tests pin. Vertex does not send it.
- Children that arrive after their empty container: Vertex sends the end marker last.
- The reproduction example under `examples/`.
