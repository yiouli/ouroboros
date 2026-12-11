/**
 * The ticket adapter signature and the stage table that index.ts and the adapters behind it share, kept apart so
 * that neither imports the other.
 */
import type { Stage as RecordStage } from "../work.js";

/** A ticket as an adapter reads it. */
export interface Ticket {
  id: string; title: string; url: string; state: "open" | "closed";
  /** The latest of the ticket's update and comment times, ISO. */
  lastActivityAt: string;
}
/** What `ob tracker show --json` prints: the ticket and its pull requests. The supervisor parses it as is. */
export interface TicketView extends Ticket {
  pullRequests: PullRequestView[];
  /** How the ticket was closed, from the tracker, for the supervisor's stale-record check (GH-1040). */
  closing: Closing;
}
export interface PullRequestView {
  url: string; number: number; state: "open" | "merged" | "closed"; draft: boolean;
  checks: "passing" | "failing" | "pending" | "none";
  reviewDecision: "approved" | "changes_requested" | "review_required" | null;
  updatedAt: string;
}
/** How a ticket was closed, as its tracker records it. */
export interface Closing {
  /** Closed as done, not as not planned or a duplicate. */
  completed: boolean;
  prs: { url: string; state: PullRequestView["state"]; mergedAt: string | null }[];
}
/** The stages a ticket is labelled with: the work record's own, which an abandoned build leaves without a label. */
export const STAGES = ["understanding", "setting_criteria", "designing", "planning_tasks", "building", "delivering", "delivered"] as const satisfies readonly Exclude<RecordStage, "abandoned">[];
export type Stage = (typeof STAGES)[number];

/**
 * The one signature every built-in ticket adapter implements (docs/ob-hello/redesign-gaps.md, D13). Each id is
 * passed as ob holds it (`GH-717`, `#717`, `717`), and the adapter maps it to its tracker's own. The calls are
 * synchronous.
 */
export interface TicketAdapter {
  /** The tracker, in words: `github issues at acme/shop`. */
  describe(): { system: string };
  get(id: string): Ticket;
  /** Marks the ticket with one stage, or with none. */
  setStage(id: string, stage: Stage | null): void;
  setBlocked(id: string, blocked: boolean): void;
  /** Links the pull request, by URL, from the ticket, once however often it is called. */
  linkPr(id: string, prUrl: string): void;
  /** Whether the ticket was closed as completed, and the pull requests the tracker says closed it. */
  closing(id: string): Closing;
}
