// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionsTab } from "./SessionsTab";

const build = (name: string, state: string, sessionId: string | null) => ({
  state,
  name,
  title: null,
  link: null,
  progress: "Building",
  movedAt: Date.now(),
  thread: null,
  sessionId,
});

const data = {
  builds: [build("GH-1", "waiting_on_you", "s1"), build("GH-2", "in_progress", null)],
  sessions: [{ id: "s3", title: "Try a thing", status: "idle", movedAt: Date.now() }],
};

vi.mock("@tanstack/react-query", () => ({ useSuspenseQuery: () => ({ data }) }));
vi.mock("@/web/lib/api/queries", () => ({ projectOverviewQuery: () => ({}) }));
vi.mock("@lingui/react", () => ({ Trans: ({ id }: { id?: string }) => <>{id ?? ""}</> }));
vi.mock("jotai", () => ({ useAtomValue: () => new Map() }));
vi.mock("@/lib/virtual-messages/virtualMessageStore", () => ({
  virtualMessagesAtom: "vm",
  removeVirtualMessage: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    search,
    ...rest
  }: {
    children: React.ReactNode;
    search?: { sessionId?: string };
    "data-testid"?: string;
  }) => (
    <a href="#" data-testid={rest["data-testid"]} data-session={search?.sessionId}>
      {children}
    </a>
  ),
}));

describe("SessionsTab (GH-1143)", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
  });

  it("lists the builds in the given order, then the sessions; a row opens its session", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root?.render(<SessionsTab currentSessionId="" projectId="p" />));
    const rows = [
      ...(container.querySelectorAll("[data-testid^='build-'], [data-testid^='session-']") ?? []),
    ];
    expect(
      rows.map((r) => [r.getAttribute("data-testid"), r.tagName, r.getAttribute("data-session")]),
    ).toEqual([
      ["build-GH-1", "A", "s1"],
      // A build with no session to open is a plain row.
      ["build-GH-2", "DIV", null],
      ["session-s3", "A", "s3"],
    ]);
    expect(container.textContent).toContain("sessions.build.waiting_on_you");
    expect(container.textContent).toContain("Try a thing");
  });
});
