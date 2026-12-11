/**
 * `ob proof redact` (docs/ouroboros/implementation.md §12): makes a log or transcript safe to post on a PR.
 * It removes tokens, email addresses and home paths, then scans what is left for secrets. A scan
 * hit holds the post: the row's blocker becomes `secret`.
 *
 * The pattern set is deliberately small and conservative, so it never mangles ordinary output:
 *   - GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_ and github_pat_
 *   - Slack tokens: xoxa-, xoxb-, xoxp-, xoxr-, xoxs-
 *   - AWS access key ids: AKIA followed by 16 capitals or digits
 *   - Anthropic keys: sk-ant-
 * Each is replaced with `[redacted <kind>]`. A private key block (`-----BEGIN ... PRIVATE KEY-----`)
 * is never redacted, only found: a key in a transcript means the run handled a credential, and a
 * person should look before anything of it is posted.
 */
import { homedir } from "node:os";

const TOKENS: [string, RegExp][] = [
  ["github token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ["slack token", /\bxox[abprs]-[A-Za-z0-9-]{6,}/g],
  ["aws access key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["anthropic key", /\bsk-ant-[A-Za-z0-9_-]{10,}/g],
];
const SECRETS: [string, RegExp][] = [...TOKENS, ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g]];
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
/** Any user's home folder, not only this machine's. */
const HOMES = /(?<![\w.-])(?:(?:\/home|\/Users)\/[^/\s"'`]+|\/root(?=[/\s"'`]|$))/gm;

export interface Redacted { text: string; secrets: string[] }

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function redact(text: string, home = homedir()): Redacted {
  let out = text;
  for (const [kind, re] of TOKENS) out = out.replace(re, `[redacted ${kind}]`);
  out = out.replace(EMAIL, "[redacted email]");
  if (home && home !== "/") out = out.replace(new RegExp(`${escape(home)}(?=[/\\s"'\`]|$)`, "gm"), "~");
  out = out.replace(HOMES, "~");
  const secrets = SECRETS.filter(([, re]) => { re.lastIndex = 0; return re.test(out); }).map(([kind]) => kind);
  return { text: out, secrets };
}
