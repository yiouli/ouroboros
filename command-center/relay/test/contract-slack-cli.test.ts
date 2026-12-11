import { describe, expect, it } from "vitest";
import { setupContext } from "../src/setup/context.js";
import { findSlackCli, newerVersion, slack, TESTED_SLACK_CLI } from "../src/setup/slack-cli.js";

/**
 * The flags and hook contract setup relies on, against the installed Slack CLI. Run with
 * RELAY_SLACK_CLI=1 after each Slack CLI upgrade.
 */
const contract = process.env.RELAY_SLACK_CLI === "1";

describe.skipIf(!contract)("installed Slack CLI", () => {
  const ctx = setupContext();

  it("is the official CLI, at or near the tested version", async () => {
    const cli = await findSlackCli(ctx);
    expect(cli).not.toBeNull();
    expect(cli!.version).toBeDefined();
    if (newerVersion(cli!.version!, TESTED_SLACK_CLI)) console.warn(`Slack CLI ${cli!.version} is newer than the tested ${TESTED_SLACK_CLI}`);
  });

  it("has the login flags setup uses", async () => {
    const cli = (await findSlackCli(ctx))!;
    const help = await slack(ctx, cli, ["login", "--help"]);
    const text = help.stdout + help.stderr;
    for (const flag of ["--no-prompt", "--ticket", "--challenge"]) expect(text).toContain(flag);
  });

  it("has the run flags the launcher uses", async () => {
    const cli = (await findSlackCli(ctx))!;
    const help = await slack(ctx, cli, ["run", "--help"]);
    const text = help.stdout + help.stderr;
    for (const flag of ["--manifest-source", "--hide-triggers", "--skip-update", "--app", "--team"]) expect(text).toContain(flag);
  });

  it("prints auth list in the shape setup parses", async () => {
    const cli = (await findSlackCli(ctx))!;
    const r = await slack(ctx, cli, ["auth", "list"]);
    expect(r.code).toBe(0);
    if (/Team ID/.test(r.stdout)) expect(r.stdout).toMatch(/\(Team ID: [TE][A-Z0-9]+\)\s*\nUser ID: [UW][A-Z0-9]+/);
  });
});
