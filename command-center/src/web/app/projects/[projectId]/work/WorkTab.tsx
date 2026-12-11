import { Trans } from "@lingui/react";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { cn } from "@/web/utils";
import { Badge, Loading, PageMessage, ReadError } from "../context/PageState";
import { useWorkRecords } from "../context/queries";

type WorkRecord = NonNullable<ReturnType<typeof useWorkRecords>["data"]>[number];

export const ENDED = new Set(["delivered", "abandoned"]);

/** In flight first, then the rest; each group newest update first. */
export const orderRecords = <R extends { stage: string; updated_at: string }>(
  records: readonly R[],
  all: boolean,
) =>
  records
    .filter((r) => all || !ENDED.has(r.stage))
    .toSorted(
      (a, b) =>
        Number(ENDED.has(a.stage)) - Number(ENDED.has(b.stage)) ||
        b.updated_at.localeCompare(a.updated_at),
    );

export const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`;
  if (s < 129_600) return `${Math.round(s / 3600)} hours ago`;
  return `${Math.round(s / 86_400)} days ago`;
};

/** The Work tab's panel: the project's work records, each leading to its page in the main pane. */
export const WorkTab: FC<{ projectId: string; currentId?: string; all: boolean }> = ({
  projectId,
  currentId,
  all,
}) => {
  const { data, error, isPending } = useWorkRecords(projectId);
  return (
    <div className="h-full flex flex-col">
      <div className="border-b border-sidebar-border p-4">
        <h2 className="font-semibold text-lg">
          <Trans id="project_pages.work.title" message="Work records" />
        </h2>
        <p className="text-xs text-sidebar-foreground/70">
          <Trans id="project_pages.work.description" message="One record for each /ob:build" />
        </p>
        <Link
          to="/projects/$projectId/session"
          params={{ projectId }}
          search={{
            tab: "work",
            ...(currentId !== undefined ? { workId: currentId } : {}),
            all: !all,
          }}
          className="flex items-center gap-2 text-xs mt-3 text-sidebar-foreground/80"
          data-testid="work-all-switch"
        >
          <input type="checkbox" readOnly checked={all} className="pointer-events-none" />
          <Trans id="project_pages.work.show_ended" message="Show delivered and abandoned builds" />
        </Link>
      </div>
      <div className="flex-1 overflow-y-auto" data-testid="work-record-list">
        {isPending ? (
          <Loading />
        ) : error !== null ? (
          <ReadError error={error} />
        ) : data.length === 0 ? (
          <PageMessage>
            <Trans
              id="project_pages.work.empty"
              message="No work records: /ob:build writes one for each build."
            />
          </PageMessage>
        ) : (
          orderRecords<WorkRecord>(data, all).map((r) => (
            <Link
              key={r.id}
              to="/projects/$projectId/session"
              params={{ projectId }}
              search={{ tab: "work", workId: r.id, ...(all ? { all } : {}) }}
              className={cn(
                "block px-4 py-2.5 border-b border-sidebar-border/50 hover:bg-sidebar-accent transition-colors",
                currentId === r.id && "bg-sidebar-accent",
              )}
              data-testid={`work-record-${r.id}`}
            >
              <div className="text-sm font-medium truncate">{r.ticket ?? r.id}</div>
              <div className="flex items-center gap-1.5 mt-1 text-xs text-sidebar-foreground/60">
                <Badge>{r.stage.replace("_", " ")}</Badge>
                <span>{ago(r.updated_at)}</span>
              </div>
            </Link>
          ))
        )}
      </div>
    </div>
  );
};
