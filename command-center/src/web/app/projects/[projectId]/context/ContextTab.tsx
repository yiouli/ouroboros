import { Trans } from "@lingui/react";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { cn } from "@/web/utils";
import { Loading, ReadError } from "./PageState";
import { useContextGraph } from "./queries";

/** The Context tab's panel: opens the project's context graph in Neo4j Browser, in the main pane or a new tab. */
export const ContextTab: FC<{ projectId: string; showing: boolean }> = ({ projectId, showing }) => {
  const { data, error, isPending } = useContextGraph(projectId);
  return (
    <div className="h-full flex flex-col">
      <div className="border-b border-sidebar-border p-4">
        <h2 className="font-semibold text-lg">
          <Trans id="project_pages.context.title" message="Project context" />
        </h2>
        <p className="text-xs text-sidebar-foreground/70">
          <Trans
            id="project_pages.context.description"
            message="The project's context graph, in Neo4j Browser"
          />
        </p>
      </div>
      <div className="flex-1 overflow-y-auto">
        {isPending ? (
          <Loading />
        ) : error !== null ? (
          <ReadError error={error} />
        ) : (
          <>
            <Link
              to="/projects/$projectId/session"
              params={{ projectId }}
              search={{ tab: "context", graph: true }}
              className={cn(
                "block px-4 py-2.5 border-b border-sidebar-border/50 text-sm hover:bg-sidebar-accent transition-colors",
                showing && "bg-sidebar-accent",
              )}
              data-testid="context-graph-open"
            >
              <Trans id="project_pages.context.open" message="Show the graph" />
            </Link>
            <a
              href={data.url}
              target="_blank"
              rel="noreferrer"
              className="block px-4 py-2.5 border-b border-sidebar-border/50 text-sm hover:bg-sidebar-accent transition-colors"
            >
              <Trans id="project_pages.context.new_tab" message="Open it in a new tab" />
            </a>
          </>
        )}
      </div>
    </div>
  );
};
