import { Trans } from "@lingui/react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { PlusIcon } from "lucide-react";
import { type FC, type ReactNode, type RefObject, useEffect, useMemo, useRef } from "react";
import { createVirtualSessionEntries } from "@/lib/virtual-messages/createVirtualSessionEntries";
import {
  removeVirtualMessage,
  virtualMessagesAtom,
} from "@/lib/virtual-messages/virtualMessageStore";
import { Badge, PageMessage } from "@/web/app/projects/[projectId]/context/PageState";
import { ago } from "@/web/app/projects/[projectId]/work/WorkTab";
import { projectOverviewQuery } from "@/web/lib/api/queries";
import { cn } from "@/web/utils";
import { resolveSessionTitle } from "../../../../services/firstCommandToTitle";

type ProjectData = Awaited<ReturnType<ReturnType<typeof projectOverviewQuery>["queryFn"]>>;

const BUILD_STATE: Record<ProjectData["builds"][number]["state"], ReactNode> = {
  waiting_on_you: <Trans id="sessions.build.waiting_on_you" message="Waiting on you" />,
  error: <Trans id="sessions.build.error" message="Error" />,
  in_progress: <Trans id="sessions.build.in_progress" message="In progress" />,
  delivered: <Trans id="sessions.build.delivered" message="Delivered" />,
  abandoned: <Trans id="sessions.build.abandoned" message="Abandoned" />,
};

const SESSION_STATE: Record<ProjectData["sessions"][number]["status"], ReactNode> = {
  working: <Trans id="sessions.state.working" message="Working" />,
  needs_approval: <Trans id="sessions.state.needs_approval" message="Needs approval" />,
  waiting_for_input: <Trans id="sessions.state.waiting_for_input" message="Waiting for you" />,
  usage_limit: <Trans id="sessions.state.usage_limit" message="Usage limit" />,
  interrupted: <Trans id="sessions.state.interrupted" message="Interrupted" />,
  idle: <Trans id="sessions.state.idle" message="Idle" />,
};

const agoMs = (ms: number) => ago(new Date(ms).toISOString());

/** A row that opens a session, or a plain row when there is none to open. */
const Row: FC<{
  projectId: string;
  sessionId: string | null;
  active: boolean;
  activeRef: RefObject<HTMLAnchorElement | null>;
  onSelect?: () => void;
  testId: string;
  children: ReactNode;
}> = ({ projectId, sessionId, active, activeRef, onSelect, testId, children }) => {
  const className = cn(
    "block px-4 py-2.5 border-b border-sidebar-border/50 transition-colors",
    sessionId !== null && "hover:bg-sidebar-accent",
    active && "bg-sidebar-accent",
  );
  if (sessionId === null)
    return (
      <div className={className} data-testid={testId}>
        {children}
      </div>
    );
  return (
    <Link
      ref={active ? activeRef : undefined}
      to="/projects/$projectId/session"
      params={{ projectId }}
      search={{ tab: "sessions", sessionId }}
      onClick={onSelect}
      className={className}
      data-testid={testId}
    >
      {children}
    </Link>
  );
};

/**
 * The project's work as the direct messages list it (GH-1143): its builds in progress, waiting and
 * error first, then the sessions the command center ran in no build. A row opens its session.
 */
export const SessionsTab: FC<{
  currentSessionId: string;
  projectId: string;
  onSessionSelect?: () => void;
}> = ({ currentSessionId, projectId, onSessionSelect }) => {
  const { data } = useSuspenseQuery(projectOverviewQuery(projectId));
  const virtualMessages = useAtomValue(virtualMessagesAtom);
  const listed = useMemo(() => new Set(data.sessions.map((s) => s.id)), [data.sessions]);
  // A chat just started shows until the supervisor's next snapshot lists it.
  const started = useMemo(
    () => createVirtualSessionEntries(virtualMessages, projectId, listed),
    [virtualMessages, projectId, listed],
  );

  useEffect(() => {
    for (const vm of virtualMessages.values()) {
      if (vm.projectId === projectId && vm.isNewSession && listed.has(vm.sessionId)) {
        removeVirtualMessage(vm.sessionId);
      }
    }
  }, [listed, projectId, virtualMessages]);

  const activeRef = useRef<HTMLAnchorElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: fires on currentSessionId change only
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [currentSessionId]);

  const rowProps = { projectId, activeRef, onSelect: onSessionSelect };
  const empty = data.builds.length === 0 && data.sessions.length === 0 && started.length === 0;

  return (
    <div className="h-full flex flex-col">
      <div className="border-b border-sidebar-border p-4">
        <h2 className="font-semibold text-lg">
          <Trans id="sessions.title" />
        </h2>
      </div>

      <div className="flex-1 overflow-y-auto" data-testid="work-overview">
        <div className="p-2">
          <Link
            to="/projects/$projectId/session"
            params={{ projectId }}
            search={{ tab: "sessions" }}
            onClick={onSessionSelect}
            className={cn(
              "flex items-center gap-3 rounded-lg p-2.5 border-2 border-dashed border-sidebar-border/60 hover:border-blue-400/80",
              currentSessionId === "" && "bg-blue-100 dark:bg-blue-900/40 border-blue-400",
            )}
          >
            <PlusIcon className="w-4 h-4" />
            <span className="text-sm font-semibold">
              <Trans id="chat.modal.title" />
            </span>
          </Link>
        </div>
        {empty && (
          <PageMessage>
            <Trans id="sessions.empty" message="No build or session in progress." />
          </PageMessage>
        )}
        {data.builds.map(({ sessionId, ...build }) => (
          <Row
            key={build.name}
            {...rowProps}
            sessionId={sessionId}
            active={sessionId !== null && sessionId === currentSessionId}
            testId={`build-${build.name}`}
          >
            <div className="text-sm font-medium truncate">
              {build.title === null ? build.name : `${build.name} · ${build.title}`}
            </div>
            <div className="flex items-center gap-1.5 mt-1 text-xs text-sidebar-foreground/60">
              <Badge
                className={cn(
                  build.state === "waiting_on_you" && "bg-yellow-500/15",
                  build.state === "error" && "bg-red-500/15",
                )}
              >
                {BUILD_STATE[build.state]}
              </Badge>
              <span className="truncate">{build.progress}</span>
              <span className="ml-auto shrink-0">{agoMs(build.movedAt)}</span>
            </div>
          </Row>
        ))}
        {started.map((session) => (
          <Row
            key={session.id}
            {...rowProps}
            sessionId={session.id}
            active={session.id === currentSessionId}
            testId={`session-${session.id}`}
          >
            <div className="text-sm font-medium truncate">
              {resolveSessionTitle(null, session.meta.firstUserMessage, session.id)}
            </div>
            <div className="flex items-center gap-1.5 mt-1 text-xs text-sidebar-foreground/60">
              <Badge>{SESSION_STATE.working}</Badge>
            </div>
          </Row>
        ))}
        {data.sessions.map((session) => (
          <Row
            key={session.id}
            {...rowProps}
            sessionId={session.id}
            active={session.id === currentSessionId}
            testId={`session-${session.id}`}
          >
            <div className="text-sm font-medium truncate">{session.title}</div>
            <div className="flex items-center gap-1.5 mt-1 text-xs text-sidebar-foreground/60">
              <Badge>{SESSION_STATE[session.status]}</Badge>
              <span className="ml-auto shrink-0">{agoMs(session.movedAt)}</span>
            </div>
          </Row>
        ))}
      </div>
    </div>
  );
};
