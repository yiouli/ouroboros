<!-- Generated from design.yaml by ob design render. Edit the source, not this file. -->

# Thumbnailer: implementation

[Review](review.md) · [Appendix](appendix.md)

```ts
interface ResizeJob { original: string; sizes: ("small" | "medium" | "large")[] }
```

A failed job is retried five times, then parked.[[4]](appendix.md#4-retries)

| Increment | Scope | Depends on | Done when |
| --- | --- | --- | --- |
| 1. Queue | The queue and the upload's enqueue | none | The upload test returns in under a second |
| 2. Worker | The worker and the library | 1 | Three sizes exist for each fixture photo |
