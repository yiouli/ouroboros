# Building again the images the hosted registry lost (GH-108)

On Pixie's hosted service, an environment whose images the registry no longer holds fails to start with "a pinned
image is gone from the registry", and no `pixie-env up` or `down` gets it out. This design makes the next
`pixie-env up` build those images again.

## Why it happens

The executor deletes each image from the registry bucket 14 days after its push. The control plane isn't told. It
keeps the build's record, and two of its answers come from that record alone, because it can't reach the registry or
the executor:

1. The build step asks which images exist (`images/resolve`), and the control plane says the deleted one is present.
2. If the build step asks for a build anyway (`images/request`), the control plane finds the same record and answers
   "already built".

So nothing is built, and the start pulls an image that isn't there. Fixing only the first answer would leave the
second one wrong.

It reaches every hosted project with an image unchanged for 14 days. On 2026-12-31 the bucket held no
`ouroboros-graphiti` image at all, so every environment of this repo that starts graphiti failed.

## What changes

The executor runs the build step and already reads the registry bucket, so it checks both answers there
(`hostedRecords` in `packages/envd/src/agent/build-requests.ts`):

- An image the control plane calls present counts as absent unless its tag still holds the recorded digest.
- A build the control plane calls already built is asked for again with `force`, which makes it queue a real build,
  unless the tag still holds the recorded digest.

The new build's record is the newest one for the tag, so later answers are right without any cleanup.

One check in the executor loosens. Before it runs a build, it compares the request it holds with the one the control
plane queued, and `force` counted as a difference. Two environments that lose one image together share a build, and
one may ask with `force` and the other without, so the comparison now leaves `force` out. `force` decides only whether
to build, never what is built, and the request's hash already leaves it out.

## Choices

- **The check is in the executor, not the control plane.** The control plane would need the executor to report every
  deletion, a new database write and a second deployment, and an image lost any other way would still be called
  present.
- **Images are still deleted 14 days after their push, even ones in use.** Such an image now costs one build every
  14 days. Its build cache is deleted on its own schedule, so that build can be a full one.
- **`image.resolve` called straight over envd's socket still answers from records on the hosted service.** No
  `pixie-env` command, MCP tool or product code makes that call there.

## Shipping it

Only the executor needs a new release, on the `pixie-cluster` stack. The control plane, its database and people's
machines need nothing.
