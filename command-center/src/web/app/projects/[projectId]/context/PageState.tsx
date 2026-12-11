import { Trans } from "@lingui/react";
import type { FC, ReactNode } from "react";

/** What a project page shows while it loads, when ob failed, or when there is nothing to list. */
export const PageMessage: FC<{ children: ReactNode; tone?: "error" | "muted" }> = ({
  children,
  tone = "muted",
}) => (
  <div
    className={
      tone === "error"
        ? "p-4 text-sm text-destructive whitespace-pre-wrap"
        : "p-4 text-sm text-muted-foreground"
    }
    data-testid={tone === "error" ? "project-page-error" : "project-page-message"}
  >
    {children}
  </div>
);

export const Loading: FC = () => (
  <PageMessage>
    <Trans id="project_pages.loading" message="Loading…" />
  </PageMessage>
);

export const ReadError: FC<{ error: Error }> = ({ error }) => (
  <PageMessage tone="error">{error.message}</PageMessage>
);

export const Badge: FC<{ children: ReactNode; className?: string }> = ({ children, className }) => (
  <span
    className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium border ${className ?? "border-border text-muted-foreground"}`}
  >
    {children}
  </span>
);
