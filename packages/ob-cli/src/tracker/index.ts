/**
 * The work tracker: `ob tracker show` reads a ticket and its pull requests for the supervisor. The profile's
 * `tickets.adapter` selects one of ob's built-in adapters, which all implement TicketAdapter (D13); the only one so
 * far is GitHub's, `builtin:github`. Pull requests are read from source control here, outside the adapter.
 */
import { loadProfile, type Profile } from "../profile.js";
import type { WorkRecord } from "../work.js";
import { ghAsync } from "./gh.js";
import { GitHubAdapter } from "./github.js";
import type { PullRequestView, TicketAdapter, TicketView } from "./stages.js";

export * from "./stages.js";
export { ticketNumber } from "./github.js";

/** The built-in GitHub adapter, as `tickets.adapter` names it. */
export const BUILTIN_GITHUB = "builtin:github";

/** The repository the profile names, as `owner/name`, or undefined for the one gh finds itself. */
const repoOf = (profile: Profile): string | undefined => (profile.values["project.repo"] as string | undefined) || undefined;

/** The adapter the profile's `tickets.adapter` selects, or null when it selects none or one ob does not ship. */
export function adapterFor(profile: Profile): TicketAdapter | null {
  if (profile.values["tickets.adapter"] !== BUILTIN_GITHUB) return null;
  return new GitHubAdapter(repoOf(profile));
}

/** What a ticket shows of its work record: the stage label, the blocked label and the linked pull requests. */
const shown = (r: WorkRecord) =>
  JSON.stringify([r.stage === "abandoned" ? null : r.stage, r.blockers.some((b) => b.cleared_at === null), r.prs]);

/**
 * Brings a work record's ticket in line with the record after a write, when the write changed what the ticket shows
 * (`before` is undefined for a new record). It sets the whole of it, so a sync that failed is made good by the next
 * one. A record with no ticket, or a profile with no ticket adapter, syncs nothing. Returns why the sync failed, and
 * never throws: the record is written either way.
 */
export function syncTicket(before: WorkRecord | undefined, after: WorkRecord): string | undefined {
  const ticket = after.ticket;
  if (!ticket || (before && shown(before) === shown(after))) return undefined;
  try {
    const adapter = adapterFor(loadProfile());
    if (!adapter) return undefined;
    adapter.setStage(ticket, after.stage === "abandoned" ? null : after.stage);
    adapter.setBlocked(ticket, after.blockers.some((b) => b.cleared_at === null));
    for (const pr of after.prs) adapter.linkPr(ticket, pr);
    return undefined;
  } catch (e) {
    return `ob: ticket sync of ${ticket} failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

interface PrJson {
  url: string; number: number; state: string; isDraft: boolean; reviewDecision: string | null; updatedAt: string;
  statusCheckRollup: { status?: string; conclusion?: string; state?: string }[] | null;
}

const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

/** One state for all of a pull request's checks and statuses: any failure fails, else anything unfinished is pending. */
export function checksOf(rollup: PrJson["statusCheckRollup"]): PullRequestView["checks"] {
  if (!rollup?.length) return "none";
  const results = rollup.map((c) => (c.state !== undefined ? c.state : c.status === "COMPLETED" ? (c.conclusion ?? "") : "PENDING"));
  if (results.some((r) => FAILED.has(r))) return "failing";
  if (results.some((r) => r === "PENDING" || r === "EXPECTED" || r === "")) return "pending";
  return "passing";
}

const PR_STATES: Record<string, PullRequestView["state"]> = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };

/** A pull request from source control (`gh pr view`), given as a URL or a number in the repository. */
async function pullRequest(ref: string, repo: string | undefined): Promise<PullRequestView> {
  const num = String(ref).match(/^#?(\d+)$/)?.[1];
  const args = num ? ["pr", "view", num, ...(repo ? ["-R", repo] : [])] : ["pr", "view", ref];
  const p = JSON.parse(await ghAsync([...args, "--json", "url,number,state,isDraft,statusCheckRollup,reviewDecision,updatedAt"])) as PrJson;
  const state = PR_STATES[p.state];
  if (!state) throw new Error(`gh printed pull request ${p.url} with state ${p.state}, which ob does not know`);
  const decision = (p.reviewDecision || "").toLowerCase();
  return {
    url: p.url, number: p.number, state, draft: p.isDraft,
    checks: checksOf(p.statusCheckRollup),
    reviewDecision: decision === "approved" || decision === "changes_requested" || decision === "review_required" ? decision : null,
    updatedAt: p.updatedAt,
  };
}

/** What `ob tracker prs` prints: each pull request from source control, with no ticket and no adapter. */
export function showPullRequests(profile: Profile, prs: string[]): Promise<PullRequestView[]> {
  const repo = repoOf(profile);
  return Promise.all(prs.map((ref) => pullRequest(ref, repo)));
}

/** What `ob tracker show` prints: the ticket from the adapter, and each of its pull requests from source control. */
export async function showTicket(adapter: TicketAdapter, profile: Profile, ticket: string, prs: string[]): Promise<TicketView> {
  const t = adapter.get(ticket);
  const repo = repoOf(profile);
  return { ...t, pullRequests: await Promise.all(prs.map((ref) => pullRequest(ref, repo))), closing: adapter.closing(ticket) };
}
