import { Trans } from "@lingui/react";
import { Link } from "@tanstack/react-router";
import { CheckIcon, ExternalLinkIcon } from "lucide-react";
import type { FC, ReactNode } from "react";
import { cn } from "@/web/utils";
import { Badge, Loading, PageMessage, ReadError } from "../context/PageState";
import { useWorkRecords } from "../context/queries";
import { ago } from "./WorkTab";

const STAGES = [
  "understanding",
  "setting_criteria",
  "designing",
  "planning_tasks",
  "building",
  "delivering",
  "delivered",
];
const label = (s: string) => s.replace("_", " ");

const STATUS_STYLE: Record<string, string> = {
  passed: "border-emerald-500/40 text-emerald-600 dark:text-emerald-400",
  done: "border-emerald-500/40 text-emerald-600 dark:text-emerald-400",
  failed: "border-red-500/40 text-red-600 dark:text-red-400",
  building: "border-sky-500/40 text-sky-600 dark:text-sky-400",
  verifying: "border-sky-500/40 text-sky-600 dark:text-sky-400",
  merged: "border-violet-500/40 text-violet-600 dark:text-violet-400",
  open: "border-emerald-500/40 text-emerald-600 dark:text-emerald-400",
};

/** One work record, in the main pane. */
export const WorkRecordPage: FC<{ projectId: string; workId: string }> = ({
  projectId,
  workId,
}) => {
  const { data, error, isPending } = useWorkRecords(projectId);
  if (isPending) return <Loading />;
  if (error !== null) return <ReadError error={error} />;
  const r = data.find((x) => x.id === workId);
  if (r === undefined)
    return (
      <div>
        <PageMessage>
          <Trans id="project_pages.work.not_found" message="This work record no longer exists." />
        </PageMessage>
        <div className="px-4">
          <Link
            to="/projects/$projectId/session"
            params={{ projectId }}
            search={{ tab: "work" }}
            className="text-sm underline"
          >
            <Trans id="project_pages.work.back" message="Back to the work records" />
          </Link>
        </div>
      </div>
    );
  const at = STAGES.indexOf(r.stage);
  const passed = r.criteria.filter((c) => c.status === "passed").length;
  const done = r.tasks.filter((t) => t.state === "done").length;

  return (
    <div className="h-full overflow-y-auto px-6 py-5" data-testid="work-record-page">
      <h1 className="text-xl font-semibold">{r.ticket ?? r.id}</h1>
      <p className="text-xs text-muted-foreground mt-1">
        {r.id} · <Trans id="project_pages.work.updated" message="updated" /> {ago(r.updated_at)}
      </p>

      <ol className="flex flex-wrap items-center gap-1 mt-4 text-xs" data-testid="stage-line">
        {r.stage === "abandoned" ? (
          <Badge className="border-red-500/40 text-red-600 dark:text-red-400">abandoned</Badge>
        ) : (
          STAGES.map((s, i) => (
            <li key={s} className="flex items-center gap-1">
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 border flex items-center gap-1",
                  i < at && "border-emerald-500/40 text-emerald-600 dark:text-emerald-400",
                  i === at && "bg-primary text-primary-foreground border-primary font-medium",
                  i > at && "text-muted-foreground",
                )}
                data-current={i === at ? "true" : undefined}
              >
                {i < at && <CheckIcon className="w-3 h-3" />}
                {label(s)}
              </span>
              {i < STAGES.length - 1 && <span className="text-muted-foreground">›</span>}
            </li>
          ))
        )}
      </ol>

      <Section title="Requirements">
        {r.requirements === "" ? (
          <Muted>Not stated yet.</Muted>
        ) : (
          <p className="whitespace-pre-wrap text-sm">{r.requirements}</p>
        )}
      </Section>

      <Section title="Designs">
        {r.designs.length === 0 ? (
          <Muted>None.</Muted>
        ) : (
          <ul className="text-sm space-y-1">
            {r.designs.map((d) => (
              <li key={d.url}>
                <Ext href={d.url}>{d.title}</Ext>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        title={`Completion criteria (${passed}/${r.criteria.length} passed)`}
        testId="work-criteria"
      >
        {r.criteria.length === 0 ? (
          <Muted>None set yet.</Muted>
        ) : (
          <ul className="text-sm space-y-1.5">
            {r.criteria.map((c, i) => (
              <li key={i} className="flex gap-2 items-start">
                <Badge className={STATUS_STYLE[c.status]}>{label(c.status)}</Badge>
                <span>{c.text}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title={`Tasks (${done}/${r.tasks.length} done)`} testId="work-tasks">
        {r.tasks.length === 0 ? (
          <Muted>None planned yet.</Muted>
        ) : (
          <ol className="text-sm space-y-1.5">
            {r.tasks.map((t, i) => (
              <li key={i} className="flex gap-2 items-start">
                <span className="text-muted-foreground w-5 text-right">{i + 1}.</span>
                <Badge className={STATUS_STYLE[t.state]}>{t.state}</Badge>
                <span>{t.title}</span>
              </li>
            ))}
          </ol>
        )}
      </Section>

      <Section title="Pull requests" testId="work-prs">
        {r.pullRequests.length === 0 ? (
          <Muted>None opened yet.</Muted>
        ) : (
          <ul className="text-sm space-y-1">
            {r.pullRequests.map((p) => (
              <li key={p.url} className="flex items-center gap-2">
                <Ext href={p.url}>{p.url.replace(/^https:\/\/github\.com\//, "")}</Ext>
                {p.state !== null && (
                  <Badge className={STATUS_STYLE[p.state]}>
                    {p.draft === true ? "draft" : p.state}
                  </Badge>
                )}
                {p.checks !== null && p.checks !== "none" && <Badge>checks {p.checks}</Badge>}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Blockers">
        {r.blockers.length === 0 ? (
          <Muted>None.</Muted>
        ) : (
          <ul className="text-sm space-y-1.5">
            {r.blockers
              .toSorted((a, b) => Number(a.cleared_at !== null) - Number(b.cleared_at !== null))
              .map((b, i) => (
                <li key={i} className="flex gap-2 items-start">
                  <Badge
                    className={
                      b.cleared_at === null
                        ? "border-red-500/40 text-red-600 dark:text-red-400"
                        : undefined
                    }
                  >
                    {b.cleared_at === null ? "open" : "cleared"}
                  </Badge>
                  <span>
                    {b.needs}
                    <span className="text-xs text-muted-foreground">
                      {" "}
                      · opened {ago(b.opened_at)}
                      {b.cleared_at !== null && `, cleared ${ago(b.cleared_at)}`}
                    </span>
                  </span>
                </li>
              ))}
          </ul>
        )}
      </Section>

      <Section title="Sessions" testId="work-sessions">
        {r.sessions.length === 0 ? (
          <Muted>None.</Muted>
        ) : (
          <ul className="text-sm space-y-1">
            {r.sessions.map((id) => (
              <li key={id}>
                <Link
                  to="/projects/$projectId/session"
                  params={{ projectId }}
                  search={{ tab: "sessions", sessionId: id }}
                  className="font-mono text-xs underline"
                  data-testid="work-session-link"
                >
                  {id}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
};

const Section: FC<{ title: string; children: ReactNode; testId?: string }> = ({
  title,
  children,
  testId,
}) => (
  <section className="mt-6" data-testid={testId}>
    <h2 className="text-sm font-semibold mb-2">{title}</h2>
    {children}
  </section>
);
const Muted: FC<{ children: ReactNode }> = ({ children }) => (
  <p className="text-sm text-muted-foreground">{children}</p>
);
const Ext: FC<{ href: string; children: ReactNode }> = ({ href, children }) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer"
    className="inline-flex items-center gap-1 underline"
  >
    {children}
    <ExternalLinkIcon className="w-3 h-3" />
  </a>
);
