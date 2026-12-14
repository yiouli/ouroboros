import { describe, expect, it } from "vitest";
import {
  isSignedOutMessage,
  isSignedOutResult,
  signedOutDm,
  signedOutMessage,
  signedOutReply,
  worksAgainMessage,
} from "./signedOut.ts";

describe("signed-out words", () => {
  it("names the machine and the command to run there", () => {
    const text = signedOutMessage("alienware");
    expect(text).toContain("**Claude Code is signed out on alienware**");
    expect(text).toContain("Run `claude auth login` on alienware to sign it in again.");
    expect(text).toContain("the sessions get the messages they missed");
  });

  it("leaves Slack's emoji code to Slack", () => {
    expect(signedOutMessage("alienware")).toMatch(/^\*\*Claude Code/);
    expect(signedOutDm("alienware")).toBe(`:warning: ${signedOutMessage("alienware")}`);
  });

  it("quotes Claude Code's own words under the same message", () => {
    expect(signedOutReply("alienware", "Failed to authenticate.\nAPI Error: 401")).toBe(
      `:warning: ${signedOutMessage("alienware")}\n\n> Failed to authenticate.\n> API Error: 401`,
    );
  });

  it("names only what went out late once it works again", () => {
    expect(worksAgainMessage("alienware", { summary: false, sessions: 0 })).toBe(
      ":white_check_mark: **Claude Code works again on alienware.**",
    );
    expect(worksAgainMessage("alienware", { summary: true, sessions: 2 })).toBe(
      ":white_check_mark: **Claude Code works again on alienware.** The morning summary that waited goes out now, and 2 sessions get the messages they missed.",
    );
    expect(worksAgainMessage("alienware", { summary: false, sessions: 1 })).toContain(
      "1 session gets the messages they missed.",
    );
  });
});

describe("telling a signed-out failure apart", () => {
  it("matches a session's assistant message that failed on the sign-in, and nothing else", () => {
    expect(isSignedOutMessage({ type: "assistant", error: "authentication_failed" })).toBe(true);
    expect(isSignedOutMessage({ type: "assistant", error: "rate_limit" })).toBe(false);
    expect(isSignedOutMessage({ type: "assistant" })).toBe(false);
  });

  it("matches a one-shot call refused with 401 or failed on an expired sign-in, and nothing else", () => {
    // What `claude -p --output-format json` printed for a refused token (Claude Code 2.1).
    const refused = {
      subtype: "success",
      is_error: true,
      result: "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
      api_error_status: 401,
    };
    expect(isSignedOutResult(refused)).toBe(true);
    const expired = {
      is_error: true,
      api_error_status: null,
      result: "Failed to authenticate: OAuth session expired and could not be refreshed",
    };
    expect(isSignedOutResult(expired)).toBe(true);
    const limited = {
      is_error: true,
      api_error_status: 429,
      result: "API Error: 429 rate limited",
    };
    expect(isSignedOutResult(limited)).toBe(false);
    expect(isSignedOutResult({ is_error: true, result: "timed out" })).toBe(false);
    expect(isSignedOutResult({ is_error: false, result: "{}" })).toBe(false);
  });
});
