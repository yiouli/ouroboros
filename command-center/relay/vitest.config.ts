import { defineConfig } from "vitest/config";

// mod/ has its own tests, run by `claude plugin test mod` inside Claude Code's test kit.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
