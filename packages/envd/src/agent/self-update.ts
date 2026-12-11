/**
 * The account executor's signed self-update (design §13.5, Part 1.5, ACX-7): once a day, and at once when the control
 * plane reports a newer protocol, it reads `ReleaseUrl/latest`; a version other than its own is installed by the
 * same script the stack's user-data ran, which downloads the tarball, checks it with `cosign verify-blob` against
 * `ReleaseIdentity`, switches `/opt/pixie-executor/current` and restarts the service. A stack whose `ReleaseVersion`
 * names a version never self-updates.
 */
export const DAY_MS = 86_400_000;

export interface Release { url: string; version: string; identity: string }

export interface SelfUpdateDeps {
  release: Release;
  /** The version this executor runs. */
  current: string;
  /** GET of a URL's body, trimmed. */
  fetchText(url: string): Promise<string>;
  /** Hands the version to the installer; resolves once it's started (the installer restarts this process). */
  install(version: string): Promise<void>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  intervalMs?: number;
}

export type UpdateOutcome = { kind: "pinned" | "current" | "installing"; version: string } | { kind: "failed"; error: string };

export class SelfUpdate {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<UpdateOutcome> | null = null;

  constructor(private readonly d: SelfUpdateDeps) {}

  /** Whether the stack pins a version: then nothing here ever installs. */
  get pinned(): boolean { return this.d.release.version !== "latest"; }

  /** One check; concurrent callers share it. */
  check(reason: "daily" | "protocol" | "start"): Promise<UpdateOutcome> {
    this.running ??= this.checkNow(reason).finally(() => { this.running = null; });
    return this.running;
  }

  private async checkNow(reason: string): Promise<UpdateOutcome> {
    if (this.pinned) return { kind: "pinned", version: this.d.release.version };
    let latest: string;
    try {
      latest = await this.d.fetchText(`${this.d.release.url.replace(/\/+$/, "")}/latest`);
    } catch (e) {
      this.d.log?.("self-update: couldn't read the latest release", { reason, err: (e as Error).message });
      return { kind: "failed", error: (e as Error).message };
    }
    if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(latest)) return { kind: "failed", error: "ReleaseUrl/latest doesn't name a version" };
    if (latest === this.d.current) return { kind: "current", version: latest };
    this.d.log?.("self-update: installing", { reason, from: this.d.current, to: latest });
    try {
      await this.d.install(latest);
    } catch (e) {
      return { kind: "failed", error: (e as Error).message };
    }
    return { kind: "installing", version: latest };
  }

  /** A protocol the control plane reported: newer than this executor's means update now. */
  onProtocol(serverProtocol: number, own: number): void {
    if (serverProtocol > own) void this.check("protocol");
  }

  start(): void {
    if (this.pinned) return;
    void this.check("start");
    this.timer = setInterval(() => void this.check("daily"), this.d.intervalMs ?? DAY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
