#!/usr/bin/env node
// Checks that each case's issue and reference PR line up, so an agent's fix can be compared with the PR.
// For each case it records, from GitHub:
//   - closer: the PR GitHub names as closing the issue (ClosedEvent.closer), and whether it is the case's PR;
//   - keyword: whether the PR's title or body says "fixes/closes/resolves #<issue>";
//   - prIssues: every issue the PR closes (more than one means a bundled PR);
//   - otherPrs: other PRs that reference the issue, merged or not (competing or follow-up fixes);
//   - lag: days between the PR's merge and the issue's close;
//   - files: the PR's files, so off-topic changes stand out.
// It writes audit.json next to cases.json and prints one line per case. Needs a logged-in `gh`.
//   node audit-cases.mjs [<case id>...]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const only = process.argv.slice(2);
const gql = (query) => JSON.parse(execFileSync("gh", ["api", "graphql", "-f", `query=${query}`], { encoding: "utf8", maxBuffer: 64 << 20 })).data;

const out = [];
for (const c of cases) {
  if (only.length && !only.includes(c.id)) continue;
  const [owner, name] = c.repo.split("/");
  const d = gql(`{repository(owner:"${owner}",name:"${name}"){
    issue(number:${c.issue}){title closedAt stateReason
      closedByPullRequestsReferences(first:10,includeClosedPrs:true){nodes{number merged}}
      timelineItems(first:100,itemTypes:[CLOSED_EVENT,CROSS_REFERENCED_EVENT,CONNECTED_EVENT]){nodes{__typename
        ... on ClosedEvent{createdAt closer{__typename ... on PullRequest{number} ... on Commit{oid}}}
        ... on CrossReferencedEvent{source{__typename ... on PullRequest{number title merged state}}}
        ... on ConnectedEvent{subject{__typename ... on PullRequest{number title merged state}}}}}}
    pullRequest(number:${c.pr}){title body mergedAt author{login} additions deletions changedFiles
      closingIssuesReferences(first:20){nodes{number}}
      files(first:100){nodes{path additions deletions}}}}}`).repository;
  const { issue, pullRequest: pr } = d;
  const closed = issue.timelineItems.nodes.filter((n) => n.__typename === "ClosedEvent").at(-1);
  const closer = closed?.closer?.number ?? (closed?.closer?.oid ? `commit ${closed.closer.oid.slice(0, 8)}` : null);
  const re = new RegExp(`\\b(fix(e[sd])?|close[sd]?|resolve[sd]?)\\s*:?\\s*(${c.repo.replace("/", "\\/")})?#${c.issue}\\b`, "i");
  const refs = issue.timelineItems.nodes.map((n) => n.source ?? n.subject).filter((p) => p?.__typename === "PullRequest" && p.number !== c.pr);
  const otherPrs = [...new Map(refs.map((p) => [p.number, { number: p.number, title: p.title, merged: p.merged, state: p.state }])).values()];
  const prIssues = pr.closingIssuesReferences.nodes.map((n) => n.number);
  const lag = issue.closedAt && pr.mergedAt ? Math.round((Date.parse(issue.closedAt) - Date.parse(pr.mergedAt)) / 864e5 * 10) / 10 : null;
  const r = {
    id: c.id, issueTitle: issue.title, prTitle: pr.title, prAuthor: pr.author?.login, merged: !!pr.mergedAt,
    closer, closerIsPr: closer === c.pr, keyword: re.test(`${pr.title}\n${pr.body}`), prIssues,
    otherPrs, lag, size: { lines: pr.additions + pr.deletions, files: pr.changedFiles },
    files: pr.files.nodes.map((f) => `${f.path} +${f.additions}-${f.deletions}`),
    prBody: (pr.body ?? "").slice(0, 1500),
  };
  out.push(r);
  const flags = [!r.closerIsPr && `closer=${r.closer ?? "none"}`, !r.keyword && "no-keyword", prIssues.length > 1 && `closes ${prIssues.length} issues`,
    otherPrs.filter((p) => p.merged).length && `other merged PRs ${otherPrs.filter((p) => p.merged).map((p) => "#" + p.number).join(",")}`,
    otherPrs.filter((p) => !p.merged).length && `other unmerged PRs ${otherPrs.filter((p) => !p.merged).map((p) => "#" + p.number).join(",")}`,
    lag != null && Math.abs(lag) > 2 && `close lag ${lag}d`].filter(Boolean);
  console.log(`${c.id.padEnd(28)} ${flags.length ? flags.join("; ") : "clean"}`);
}
writeFileSync(join(HERE, only.length ? "audit.partial.json" : "audit.json"), JSON.stringify(out, null, 1) + "\n");
