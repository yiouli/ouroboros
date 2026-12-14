// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, test, vi } from "vitest";
import { SignedOutNotice } from "@/web/app/projects/[projectId]/sessions/[sessionId]/components/conversationList/SignedOutNotice";

vi.mock("@/web/hooks/useTheme", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

describe("SignedOutNotice", () => {
  test("says what the owner's direct message says, for this machine", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => root.render(<SignedOutNotice />));
    expect(container.querySelector("strong")?.textContent).toBe(
      "Claude Code is signed out on this machine",
    );
    expect(container.textContent).toContain("Run claude auth login on this machine");
    expect(container.textContent).toContain("the sessions get the messages they missed");
    act(() => root.unmount());
    container.remove();
  });
});
