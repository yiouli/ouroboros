/* oxlint-disable no-restricted-imports */
/* Exception: the supervisor reads /proc and runs pgrep on its own timer, outside any Effect fiber. */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { z } from "zod";
import type { BackgroundTask } from "../sync/functions/ingestState.ts";

/**
 * What a background command does, read from its processes (GH-98): `running` does work; `timed` only
 * sleeps until its time is up; `quiet` waits for something; `stuck` waits for a process by a search
 * that finds only such waits, so it never ends; `gone` has no process left; `unknown` never showed one,
 * such as a sub-agent, or any task where there is no `/proc`.
 */
export const backgroundFactsSchema = z.object({
  id: z.string(),
  command: z.string().nullable(),
  startedAt: z.number(),
  state: z.enum(["running", "timed", "quiet", "stuck", "gone", "unknown"]),
  /** When it got into `state`. */
  since: z.number(),
  /** The processor time, bytes moved and output size of its processes at the last reading. */
  used: z.number().nullable(),
});
export type BackgroundFacts = z.infer<typeof backgroundFactsSchema>;

type Process = {
  pid: number;
  ppid: number;
  name: string;
  /** Processor time in ticks, its ended children's included. */
  ticks: number;
};
type TaskProcesses = { processes: Process[]; outputBytes: number };

const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash"]);
const LOOP = /(?:^|[;&|({\n]|\b(?:do|then|else))\s*(?:while|until|for)\s/;
/** A loop that goes on while `pgrep -f` finds its pattern; the pattern is the first group, quoted or not. */
const PGREP_WAIT =
  /\b(?:while|until\s+!)\s+pgrep\s+-[al]*f[al]*\s+('[^']*'|"[^"$`\\]*"|[^\s'"$`\\;|&<>()-][^\s'"$`\\;|&<>()]*)\s*(?:(?:[12&]?>\s*\/dev\/null|2>&1)\s*)*[;\n]\s*do\b([\s\S]*)\bdone\b/;

/** The pattern a command waits on with `pgrep -f` until nothing matches, or null when it has no such loop. */
export const pgrepWait = (command: string): string | null => {
  const [, pattern, body] = PGREP_WAIT.exec(command) ?? [];
  if (pattern === undefined || body === undefined || /\b(?:break|exit|return)\b/.test(body))
    return null;
  return pattern.replace(/^(['"])(.*)\1$/s, "$2");
};

/** Every process on the machine, and the task each one's output goes to. Empty where there is no `/proc`. */
const readProcesses = (): { processes: Process[]; outputs: Map<number, string> } => {
  const processes: Process[] = [];
  const outputs = new Map<number, string>();
  let entries: string[];
  try {
    entries = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return { processes, outputs };
  }
  for (const entry of entries) {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).split(" ");
      const pid = Number(entry);
      processes.push({
        pid,
        ppid: Number(fields[1]),
        name: stat.slice(stat.indexOf("(") + 1, close),
        ticks: [11, 12, 13, 14].reduce((sum, i) => sum + Number(fields[i]), 0),
      });
      outputs.set(pid, readlinkSync(`/proc/${entry}/fd/1`));
    } catch {
      // It ended meanwhile, or another user runs it.
    }
  }
  return { processes, outputs };
};

/** The processes of each task: those whose output goes to `tasks/<id>.output`, and everything they started. */
const processesOf = (ids: readonly string[]): Map<string, TaskProcesses> => {
  const { processes, outputs } = readProcesses();
  const children = new Map<number, Process[]>();
  for (const p of processes) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const out = new Map<string, TaskProcesses>();
  for (const id of ids) {
    const mine = new Map<number, Process>();
    const add = (p: Process): void => {
      if (mine.has(p.pid)) return;
      mine.set(p.pid, p);
      for (const child of children.get(p.pid) ?? []) add(child);
    };
    const roots = processes.filter(
      (p) => outputs.get(p.pid)?.endsWith(`/tasks/${id}.output`) === true,
    );
    for (const p of roots) add(p);
    const output = roots[0] === undefined ? undefined : outputs.get(roots[0].pid);
    if (output !== undefined)
      out.set(id, {
        processes: [...mine.values()],
        outputBytes: statSync(output, { throwIfNoEntry: false })?.size ?? 0,
      });
  }
  return out;
};

const bytesMoved = (pid: number): number => {
  try {
    const io = readFileSync(`/proc/${pid}/io`, "utf8");
    return Number(/^rchar: (\d+)/m.exec(io)?.[1]) + Number(/^wchar: (\d+)/m.exec(io)?.[1]);
  } catch {
    return 0;
  }
};

/** Whether every process `pgrep -f` finds for `pattern` is itself waiting with pgrep, and there is one. */
const findsOnlyWaits = async (pattern: string): Promise<boolean> => {
  const found = await new Promise<string[]>((resolve) => {
    execFile("pgrep", ["-f", "--", pattern], (_error, stdout) =>
      resolve(stdout.split("\n").filter((pid) => pid !== "")),
    );
  });
  return (
    found.length > 0 &&
    found.every((pid) => {
      try {
        return /\bpgrep\b/.test(readFileSync(`/proc/${pid}/cmdline`, "utf8"));
      } catch {
        return true;
      }
    })
  );
};

/** What each open background task does now, from its processes and what the last reading said of it. */
export const readBackground = async (
  tasks: readonly BackgroundTask[],
  before: readonly BackgroundFacts[],
  now: number,
): Promise<BackgroundFacts[]> => {
  if (tasks.length === 0) return [];
  const found = processesOf(tasks.map((t) => t.id));
  return Promise.all(
    tasks.map(async (task): Promise<BackgroundFacts> => {
      const was = before.find((b) => b.id === task.id);
      const facts = (state: BackgroundFacts["state"], used: number | null): BackgroundFacts => ({
        ...task,
        state,
        since: was?.state === state ? was.since : now,
        used,
      });
      const mine = found.get(task.id);
      if (mine === undefined)
        return facts(was === undefined || was.state === "unknown" ? "unknown" : "gone", null);
      const working = mine.processes.filter((p) => !SHELLS.has(p.name) && p.name !== "sleep");
      const used =
        mine.outputBytes + working.reduce((sum, p) => sum + p.ticks + bytesMoved(p.pid), 0);
      const command = task.command ?? "";
      if (working.length === 0) {
        const pattern = pgrepWait(command);
        if (pattern !== null && (await findsOnlyWaits(pattern))) return facts("stuck", used);
        if (task.command !== null && !LOOP.test(command)) {
          if (mine.processes.some((p) => p.name === "sleep")) return facts("timed", used);
        }
      }
      // What it used changes when a process ends too, which is also work.
      const moved = was === undefined || was.used === null ? working.length > 0 : was.used !== used;
      return facts(moved ? "running" : "quiet", used);
    }),
  );
};

/** Whether none of a session's open background tasks can end by itself, so it works no more. */
export const allDead = (background: readonly BackgroundFacts[]): boolean =>
  background.length > 0 && background.every((b) => b.state === "gone" || b.state === "stuck");
