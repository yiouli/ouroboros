/** What the core drivers share: the shape of a call, the time an observation is read, and the step's name for its evidence. */
import type { EvidenceKind, RunContext } from "../run.js";

export const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The call as a map; a driver's call is always one. */
export function callOf(driver: string, how: "action" | "observation", call: unknown): Record<string, unknown> {
  if (!isMap(call)) throw new Error(`the ${driver} driver's ${how} takes a map, not ${JSON.stringify(call)}`);
  return call;
}

/** Now on the run's clock, as an ISO time. */
export const nowIso = (ctx: RunContext) => new Date(ctx.clock.now()).toISOString();

/** Whether the step captures this kind of evidence from its driver. */
export const captures = (ctx: RunContext, kind: EvidenceKind) => ctx.step?.capture.includes(kind) === true;

/** The step's id, safe in a file name. */
export const stepFile = (ctx: RunContext) => (ctx.step?.id ?? "step").replace(/[^\w.-]+/g, "-");

/** The end of a long text, which is where a command says what it ended on. */
export function tail(text: string, max = 300): string {
  const t = text.trimEnd();
  return t.length > max ? `...${t.slice(-max)}` : t;
}
