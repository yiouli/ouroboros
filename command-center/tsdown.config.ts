import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    main: "src/server/main.ts",
    // The index worker runs as its own module (design §6.3); TranscriptStore loads ./ingestWorker.js.
    ingestWorker: "src/server/core/transcript-store/ingestWorker.ts",
  },
  outDir: "dist",
  platform: "node",
  target: "node24",
  format: "esm",
  dts: false,
  clean: true,
  sourcemap: false,
  fixedExtension: false,
  copy: [
    { from: "src/server/lib/db/migrations", to: "dist" },
    // The supervisor's writer prompt, which ai.ts reads from ./prompts beside it.
    { from: "src/server/core/supervisor/prompts", to: "dist" },
  ],
  deps: {
    onlyBundle: false,
    // A workspace package built on its own; the service imports its dist as the `command-center` command does.
    neverBundle: ["@pixie/command-center-relay"],
  },
});
