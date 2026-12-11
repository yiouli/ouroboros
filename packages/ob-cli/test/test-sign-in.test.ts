import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { browserLoginCommand, chromePath, plainChromeArgs, saveSignIn, signedIn } from "../src/index.js";

const cookie = (domain: string, httpOnly: boolean, name = "c") => ({ name, value: "v", domain, path: "/", expires: -1, httpOnly, secure: true, sameSite: "Lax" });
// What a closed window left when the owner never got past Slack's sign-in: tracking cookies, none httpOnly.
const signedOut = { cookies: [cookie(".slack.com", false, "b"), cookie(".slack.com", false, "x"), cookie(".google.com", true, "NID")], origins: [] };
const signedInSlack = { cookies: [...signedOut.cookies, cookie(".slack.com", true, "d")], origins: [] };

describe("the test user's sign-in window", () => {
  it("is the machine's Chrome started plainly, with no automation switches, on the test user's own profile", () => {
    const args = plainChromeArgs("/state/browser/test-profile/pixie-swe", "https://app.slack.com");
    expect(args[0]).toBe("--user-data-dir=/state/browser/test-profile/pixie-swe");
    expect(args.at(-1)).toBe("https://app.slack.com");
    expect(args.join(" ")).not.toMatch(/enable-automation|remote-debugging|headless/);
  });

  it("finds Chrome on the PATH, and nothing when the machine has none", () => {
    const bin = mkdtempSync(join(tmpdir(), "ob-chrome-"));
    expect(chromePath(bin)).toBeUndefined();
    writeFileSync(join(bin, "google-chrome"), "#!/bin/sh\n");
    chmodSync(join(bin, "google-chrome"), 0o755);
    expect(chromePath(bin)).toBe(join(bin, "google-chrome"));
  });

  it("without Chrome, is the pinned Chromium saving to the file it is given", () => {
    expect(browserLoginCommand("https://app.slack.com", "test", "/s/test/pixie-swe.json.new")[1].slice(-3)).toEqual(["--save-storage", "/s/test/pixie-swe.json.new", "https://app.slack.com"]);
  });
});

describe("saving the test user's sign-in", () => {
  it("counts only an httpOnly cookie on the URL's own site", () => {
    expect(signedIn(signedOut, "https://app.slack.com")).toBe(false);
    expect(signedIn(signedInSlack, "https://app.slack.com/client")).toBe(true);
    expect(signedIn({ cookies: [cookie("app.slack.com", true)] }, "https://app.slack.com")).toBe(true);
    expect(signedIn({ cookies: [cookie(".notslack.com", true)] }, "https://app.slack.com")).toBe(false);
  });

  function files(state?: object, earlier?: string) {
    const dir = mkdtempSync(join(tmpdir(), "ob-signin-"));
    mkdirSync(join(dir, "test"));
    const file = join(dir, "test", "pixie-swe.json");
    if (earlier) writeFileSync(file, earlier);
    if (state) writeFileSync(`${file}.new`, JSON.stringify(state));
    return { file, tmp: `${file}.new` };
  }

  it("replaces the state file when the sign-in holds a session cookie", () => {
    const { file, tmp } = files(signedInSlack, "old");
    expect(saveSignIn(tmp, file, "https://app.slack.com", 0)).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(signedInSlack);
    expect(existsSync(tmp)).toBe(false);
  });

  it("fails, writes nothing and keeps an earlier sign-in when the window closed signed out", () => {
    const { file, tmp } = files(signedOut, "old");
    expect(saveSignIn(tmp, file, "https://app.slack.com", 0)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("old");
    expect(existsSync(tmp)).toBe(false);
    const fresh = files(signedOut);
    expect(saveSignIn(fresh.tmp, fresh.file, "https://app.slack.com", 0)).toBe(1);
    expect(existsSync(fresh.file)).toBe(false);
  });

  it("passes a failed browser's exit code on and saves nothing", () => {
    const { file, tmp } = files(signedInSlack);
    expect(saveSignIn(tmp, file, "https://app.slack.com", 3)).toBe(3);
    expect(existsSync(file)).toBe(false);
  });
});
