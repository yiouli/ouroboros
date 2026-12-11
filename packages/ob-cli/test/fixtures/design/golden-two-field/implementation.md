<!-- Generated from design.yaml by ob design render. Edit the source, not this file. -->

# Implementation

[Review](review.md)

## Interfaces

```ts
interface Reading { lux: number; at: number }
```

A missed reading keeps the last target.[^miss]

## Build plan

| Increment | Scope | Depends on | Done when |
| --- | --- | --- | --- |
| 1. Sensor | The sensor reader | none | `pnpm test sensor` passes |
| 2. Controller | The step controller | 1 | `pnpm test controller` passes |

[^miss]: The sensor drops about one reading in a thousand.
