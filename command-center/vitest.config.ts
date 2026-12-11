import { fileURLToPath, URL } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

const config = defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    globals: true,
    // relay/ is its own workspace package with its own vitest config; plugin/ is tested by
    // `claude plugin test plugin`.
    exclude: [...configDefaults.exclude, "relay/**", "plugin/**"],
    setupFiles: ["src/testing/setup/vitest.setup.ts"],
    env: {
      ENVIRONMENT: "local",
    },
  },
});

export default config;
