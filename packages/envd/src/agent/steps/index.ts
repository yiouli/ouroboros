import type { EnvJobKind } from "../../protocol/jobs.js";
import type { Step } from "../executor.js";
import { build } from "./build.js";
import { destroy, extend, reapScan, resetData, sleep, wake } from "./lifecycle.js";
import { provision } from "./provision.js";
import { seed } from "./seed.js";
import { start } from "./start.js";
import { sync } from "./sync.js";
import { verify } from "./verify.js";

export const STEPS: Record<EnvJobKind, Step> = {
  provision, sync, build, start, seed, sleep, wake, destroy, extend,
  reset_data: resetData,
  verify,
  reap_scan: reapScan,
};
