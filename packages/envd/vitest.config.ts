import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// Resolve sibling workspace packages from source, so tests don't need a prior build.
const src = (pkg: string) => fileURLToPath(new URL(`../${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@pixie/env-spec": src("env-spec"),
      "@pixie/verify": src("verify"),
    },
  },
  // Example stacks' Playwright scenarios run through verify_run, never under vitest.
  test: { exclude: [...configDefaults.exclude, "examples/**"] },
});
