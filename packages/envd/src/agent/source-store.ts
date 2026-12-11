/**
 * The executor's SourceStore, self-hosted (design §5.5): the local API registers each env key's worktree in
 * process before it calls up, so no job payload or control record carries a path. A checkout is that worktree,
 * after checking it still hashes to the tree the job serves.
 */
import { StepError } from "../protocol/jobs.js";
import type { SourceCheckout, SourceStore } from "../protocol/live.js";
import type { SourceFingerprint } from "../protocol/types.js";

export interface WorktreeHasher {
  fingerprint(worktree: string, shipIgnored: string[]): Promise<SourceFingerprint>;
}

export class WorktreeSourceStore implements SourceStore {
  private readonly worktrees = new Map<string, string>();
  /** The ship_ignored paths a worktree's tree id covers, by env key, from its last compile. */
  private readonly ignored = new Map<string, string[]>();

  constructor(private readonly hasher: WorktreeHasher) {}

  register(envKey: string, worktree: string, shipIgnored: string[] = []): void {
    this.worktrees.set(envKey, worktree);
    this.ignored.set(envKey, shipIgnored);
  }

  /** The registered worktree, unchecked: a local stack runs in it whatever it holds now. */
  path(envKey: string): string | undefined {
    return this.worktrees.get(envKey);
  }

  async checkout(project: string, envKey: string, treeId: string): Promise<SourceCheckout> {
    const dir = this.worktrees.get(envKey);
    if (!dir) throw missing(`no worktree is registered for this environment of ${project}; run env_up from its worktree`);
    const fp = await this.hasher.fingerprint(dir, this.ignored.get(envKey) ?? []).catch(() => null);
    // The error reaches the job's events and the env's last error in the control plane, which never stores a path
    // (design §5.12), so it says "the worktree": the caller knows which one, the local API keeps its path.
    if (!fp) throw missing(`the worktree of this environment of ${project} is no longer a readable git worktree`);
    if (fp.treeId !== treeId) throw missing(`the worktree no longer holds tree ${treeId.slice(0, 12)} (it now hashes to ${fp.treeId.slice(0, 12)}); run env_up again`);
    return { dir, treeId };
  }
}

function missing(message: string): StepError {
  return new StepError({ code: "source_missing", message, retryable: false });
}
