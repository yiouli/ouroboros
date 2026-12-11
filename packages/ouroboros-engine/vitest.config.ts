import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@pixie/ob-cli/work": fileURLToPath(new URL("../ob-cli/src/work.ts", import.meta.url)), "@pixie/ob-cli/profile": fileURLToPath(new URL("../ob-cli/src/profile.ts", import.meta.url)), "@pixie/ob-cli/design": fileURLToPath(new URL("../ob-cli/src/design.ts", import.meta.url)), "@pixie/ob-cli/glob": fileURLToPath(new URL("../ob-cli/src/glob.ts", import.meta.url)), "@pixie/ob-cli/parts": fileURLToPath(new URL("../ob-cli/src/parts.ts", import.meta.url)), "@pixie/ob-cli/session": fileURLToPath(new URL("../ob-cli/src/session.ts", import.meta.url)), "@pixie/ob-cli/redact": fileURLToPath(new URL("../ob-cli/src/redact.ts", import.meta.url)), "@pixie/ob-cli/tools": fileURLToPath(new URL("../ob-cli/src/tools.ts", import.meta.url)), "@pixie/verify": fileURLToPath(new URL("../verify/src/index.ts", import.meta.url)) } },
  test: { include: ["test/**/*.test.ts"], setupFiles: ["test/scratch.ts", "test/profile-guard.ts"], testTimeout: 60_000 },
});
