/**
 * GitHub issues as ob's ticket adapter, through the `gh` command. An issue carries one stage label, `ob: <stage>`,
 * and `ob: blocked` while its work record is blocked; each pull request linked to it gets one comment. The comment
 * carries a hidden marker with the pull request's URL, so the issue itself keeps which pull requests are already
 * linked, and a second record or session on the same ticket never links one twice.
 */
import { gh } from "./gh.js";
import { type Closing, STAGES, type Stage, type Ticket, type TicketAdapter } from "./stages.js";

const BLOCKED = "ob: blocked";
const LABEL_COLOR = "5319E7";
const linkMarker = (url: string) => `<!-- ob: linked pull request ${url} -->`;

/**
 * The GitHub issue number of a ticket, which the adapter receives as ob holds it: `GH-717`, any other
 * `<PREFIX>-717`, `#717` or `717`.
 */
export function ticketNumber(ticket: string): number {
  const m = ticket.match(/^(?:[A-Za-z][A-Za-z0-9_]*-|#)?(\d+)$/);
  if (m) return Number(m[1]);
  throw new Error(`ticket ${ticket} names no GitHub issue: give it as GH-<number>, #<number> or <number>`);
}

interface IssueJson { title: string; url: string; state: string; updatedAt: string; labels: { name: string }[]; comments: { body: string; createdAt: string }[] }

export class GitHubAdapter implements TicketAdapter {
  /** The repository as `owner/name`, or undefined for the one gh finds from the current directory. */
  constructor(private readonly repo: string | undefined) {}

  private repoArgs = (): string[] => (this.repo ? ["-R", this.repo] : []);

  private issue<K extends keyof IssueJson>(id: string, fields: K[]): Pick<IssueJson, K> {
    return JSON.parse(gh(["issue", "view", String(ticketNumber(id)), ...this.repoArgs(), "--json", fields.join(",")])) as Pick<IssueJson, K>;
  }

  /** Adds and removes labels on the issue, creating in the repository any added label it lacks. */
  private relabel(id: string, have: string[], want: Set<string>): void {
    const add = [...want].filter((l) => !have.includes(l));
    const remove = have.filter((l) => !want.has(l));
    if (add.length) {
      const existing = new Set((JSON.parse(gh(["label", "list", ...this.repoArgs(), "--json", "name", "--limit", "1000"])) as { name: string }[]).map((l) => l.name));
      for (const l of add.filter((x) => !existing.has(x))) {
        gh(["label", "create", l, ...this.repoArgs(), "--color", LABEL_COLOR, "--description", "Set by ob from the work record"]);
      }
    }
    if (add.length || remove.length) {
      gh(["issue", "edit", String(ticketNumber(id)), ...this.repoArgs(), ...add.flatMap((l) => ["--add-label", l]), ...remove.flatMap((l) => ["--remove-label", l])]);
    }
  }

  describe(): { system: string } {
    return { system: `github issues at ${this.repo ?? "the current directory's repository"}` };
  }

  get(id: string): Ticket {
    const issue = this.issue(id, ["title", "url", "state", "updatedAt", "comments"]);
    const times = [issue.updatedAt, ...issue.comments.map((c) => c.createdAt)].filter(Boolean);
    return {
      id, title: issue.title, url: issue.url, state: issue.state.toLowerCase() === "closed" ? "closed" : "open",
      lastActivityAt: times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)),
    };
  }

  setStage(id: string, stage: Stage | null): void {
    const have = this.issue(id, ["labels"]).labels.map((l) => l.name);
    const want = new Set(have);
    for (const s of STAGES) want.delete(`ob: ${s}`);
    if (stage) want.add(`ob: ${stage}`);
    this.relabel(id, have, want);
  }

  setBlocked(id: string, blocked: boolean): void {
    const have = this.issue(id, ["labels"]).labels.map((l) => l.name);
    const want = new Set(have);
    if (blocked) want.add(BLOCKED); else want.delete(BLOCKED);
    this.relabel(id, have, want);
  }

  closing(id: string): Closing {
    const repo = this.repo ?? (JSON.parse(gh(["repo", "view", "--json", "nameWithOwner"])) as { nameWithOwner: string }).nameWithOwner;
    const [owner, name] = repo.split("/");
    const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){state stateReason closedByPullRequestsReferences(first:20,includeClosedPrs:true){nodes{url state mergedAt}}}}}";
    const out = JSON.parse(gh(["api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${ticketNumber(id)}`])) as {
      data: { repository: { issue: { state: string; stateReason: string | null; closedByPullRequestsReferences: { nodes: { url: string; state: string; mergedAt: string | null }[] } } } };
    };
    const issue = out.data.repository.issue;
    return {
      completed: issue.state === "CLOSED" && issue.stateReason === "COMPLETED",
      prs: issue.closedByPullRequestsReferences.nodes.map((p) => ({ url: p.url, state: p.state === "MERGED" ? "merged" : p.state === "OPEN" ? "open" : "closed", mergedAt: p.mergedAt })),
    };
  }

  linkPr(id: string, prUrl: string): void {
    if (this.issue(id, ["comments"]).comments.some((c) => c.body.includes(linkMarker(prUrl)))) return;
    gh(["issue", "comment", String(ticketNumber(id)), ...this.repoArgs(), "--body", `ob linked pull request ${prUrl} to this issue.\n\n${linkMarker(prUrl)}`]);
  }
}
