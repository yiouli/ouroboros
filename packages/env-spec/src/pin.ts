import { parseDocument, Scalar, type Tags } from "yaml";
import { COMPILED_FILES } from "./compile.js";
import type { CompiledEnv } from "./types.js";

/** An image the build step resolved for a service: where the host gets it from (design §5.7, §6.1). */
export interface ImagePin {
  /** `<registry>/<repo>@<manifestDigest>`, or a local ref for the local builder. */
  image: string;
  /** `missing`: the host pulls it from the registry; `never`: the local builder loaded it. */
  pull: "missing" | "never";
}

// Compose's merge tags, kept as they are so the rewritten overlay means what the compiler wrote.
const KEEP: Tags = ["!reset", "!override"].flatMap((tag) => [
  { tag, resolve: (v: unknown) => v },
  { tag, collection: "seq" as const, resolve: (v: unknown) => v },
  { tag, collection: "map" as const, resolve: (v: unknown) => v },
]);

/**
 * Pins each built service of the overlay to the image the build step resolved, and resets its
 * `build:` so `docker compose up` on the host never builds (design §5.7 step 5).
 */
export function pinImages(compiled: CompiledEnv, pins: Record<string, ImagePin>): CompiledEnv {
  const doc = parseDocument(compiled.files[COMPILED_FILES.overlay]!, { customTags: KEEP });
  for (const b of compiled.builds) {
    const pin = pins[b.service];
    if (!pin) throw new Error(`no image was resolved for service ${b.service}`);
    doc.setIn(["services", b.service, "image"], pin.image);
    doc.setIn(["services", b.service, "pull_policy"], pin.pull);
    const reset = new Scalar(null);
    reset.tag = "!reset";
    doc.setIn(["services", b.service, "build"], reset);
  }
  return { ...compiled, files: { ...compiled.files, [COMPILED_FILES.overlay]: doc.toString({ lineWidth: 0 }) } };
}
