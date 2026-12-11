/**
 * The executor keys a machine trusts (design §13.2, docs/hosted-envd-service). A machine that connected to a hosted
 * service has nobody to carry a key to it by hand: the service runs the control plane and the executor alike. It pins
 * each executor's key the first time the control plane reports it, and refuses a different key for that executor
 * after. An owner can check a key against the one their own AWS account's stack published: account status --stack.
 */
import { readFileSync } from "node:fs";
import { parseClientConfig } from "../config.js";
import { IpcError } from "../protocol/ipc.js";
import { setHosted } from "./login.js";

export class ExecutorPins {
  /** `path` is the machine's config.yaml, which holds the pins so the daemon and the CLI share them. */
  constructor(private readonly path: string) {}

  private read() {
    return parseClientConfig(readFileSync(this.path, "utf8"));
  }

  /** Every fingerprint this machine accepts: those pinned at first use. */
  pinned(): string[] {
    return [...new Set(Object.values(this.read().executorPins))];
  }

  /**
   * Called with the key the control plane reports for an executor, before a session opens to it. The first key for an
   * executor is pinned and written down; a later, different one is refused, since a changed key is what an executor
   * someone stands in for would show.
   */
  async saw(executorId: string, fingerprint: string): Promise<void> {
    const cfg = this.read();
    const have = cfg.executorPins[executorId];
    if (have === fingerprint) return;
    if (have) {
      throw new IpcError("forbidden", `executor ${executorId}'s key changed since this machine first saw it (${have}, and ${fingerprint} since); `
        + "if the service replaced its executor, run pixie-env connect again to trust the new key", "run: pixie-env connect <address>");
    }
    setHosted(this.path, ["executor_pins", executorId], fingerprint);
  }
}
