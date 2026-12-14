import type { FC } from "react";
import { signedOutMessage } from "@/lib/signed-out/signedOut";
import { MarkdownContent } from "@/web/app/components/MarkdownContent";

/**
 * Above a turn that failed because Claude Code is signed out: what the owner's direct message says
 * (SV-R80). The web app is the machine's own page, so it names the machine as this one.
 */
export const SignedOutNotice: FC = () => (
  <div className="mb-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
    <MarkdownContent content={signedOutMessage("this machine")} />
  </div>
);
