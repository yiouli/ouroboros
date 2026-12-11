/**
 * The client role's audit to the hosted control plane (design §14.2). The local API audits every call with its
 * arguments, redacted of the project's secret values it knows; self-hosted that record stays on the machine. Hosted,
 * the arguments are content: SQL text and the rows it inserts, a command's argv, a log search pattern, a build's
 * args, and an error message may quote any of them. None of it may reach the hosted service, so I12 `audit` carries
 * who did what to which environment, and whether it failed, and nothing else. The executor keeps its own redacted
 * record of each relay call in the account's log group (ACX-6).
 */
import type { ControlApi } from "../protocol/control.js";

export function metadataOnlyAudit<C extends Pick<ControlApi, "audit">>(control: C): C {
  const out = Object.create(control) as C;
  out.audit = (entry) => {
    const failed = !!entry.detail && typeof entry.detail === "object" && "error" in (entry.detail as object);
    return control.audit({ at: entry.at, actor: entry.actor, action: entry.action, envId: entry.envId, detail: failed ? { failed: true } : null });
  };
  return out;
}
