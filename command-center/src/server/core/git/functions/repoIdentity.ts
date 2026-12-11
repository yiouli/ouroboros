export type WorktreeRecord = {
  path: string;
  bare: boolean;
  prunable: boolean;
  branch: string | null;
};

/** Parses `git worktree list --porcelain`. Prunable entries are kept: they hold deleted worktrees. */
export const parseWorktreeList = (output: string): WorktreeRecord[] => {
  const records: WorktreeRecord[] = [];
  let current: WorktreeRecord | null = null;

  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current !== null) records.push(current);
      current = {
        path: line.slice("worktree ".length),
        bare: false,
        prunable: false,
        branch: null,
      };
      continue;
    }
    if (current === null) continue;
    if (line === "bare") current.bare = true;
    else if (line.startsWith("prunable")) current.prunable = true;
    else if (line.startsWith("branch refs/heads/"))
      current.branch = line.slice("branch refs/heads/".length);
  }
  if (current !== null) records.push(current);

  return records;
};

/**
 * The folder new sessions in a project run in: the first checkout, or for a bare repository the
 * linked worktree whose folder was modified most recently.
 */
export const pickMainWorktree = (
  records: readonly WorktreeRecord[],
  mtimeMsByPath: ReadonlyMap<string, number>,
): string | null => {
  const first = records.at(0);
  if (first === undefined) return null;
  if (!first.bare) return first.path;

  let best: { path: string; mtimeMs: number } | null = null;
  for (const record of records.slice(1)) {
    if (record.prunable) continue;
    const mtimeMs = mtimeMsByPath.get(record.path) ?? 0;
    if (best === null || mtimeMs > best.mtimeMs) best = { path: record.path, mtimeMs };
  }
  return best?.path ?? null;
};

export const isInsideFolder = (child: string, folder: string): boolean =>
  child === folder || child.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/** The deepest worktree record holding `folder`, which may no longer exist on disk. */
export const findWorktreeRecordFor = (
  folder: string,
  records: readonly WorktreeRecord[],
): WorktreeRecord | undefined => {
  let best: WorktreeRecord | undefined;
  for (const record of records) {
    if (record.bare || !isInsideFolder(folder, record.path)) continue;
    if (best === undefined || record.path.length > best.path.length) best = record;
  }
  return best;
};
