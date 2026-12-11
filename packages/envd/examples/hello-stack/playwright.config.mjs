// The project's own Playwright config; verify_run wraps it and overrides baseURL, trace and video.
export default { testDir: ".", testMatch: ["e2e/*.pw.mjs", "scenarios/*.spec.ts"], timeout: 30_000 };
