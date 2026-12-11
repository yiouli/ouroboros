import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function profileDirWith(files: Record<string, string> = {}): string {
  const dir = join(mkdtempSync(join(tmpdir(), "ob-profile-")), ".ouroboros");
  cpSync(join(import.meta.dirname, "fixtures/empty"), dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

export const read = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");
export const fixture = (rel: string) => readFileSync(join(import.meta.dirname, "fixtures", rel), "utf8");

/** A machine whose command center is set up to listen on `port`, as ob finds it (PIXIE_RELAY_STATE_DIR). */
export function commandCenterAt(port: number): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "ob-cc-"));
  writeFileSync(join(dir, "config.yaml"), `web:\n  port: ${port}\n`);
  return { PIXIE_RELAY_STATE_DIR: dir };
}

export interface QueueHolder { pid: number; label: string; repo: string; session: string | null; at: string }

/** fake-command-center.mjs in a process of its own: its env, its queue as it stands, and a way to join it. */
export async function fakeCommandCenter(): Promise<{ env: Record<string, string>; url: string; view: () => Promise<{ holder: QueueHolder | null; waiting: QueueHolder[] }>; size: () => Promise<number>; hold: (pid: number, label?: string) => Promise<void>; close: () => void }> {
  const child = spawn(process.execPath, [join(import.meta.dirname, "fake-command-center.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<number>((resolve) => child.stdout!.once("data", (d: Buffer) => resolve(Number(d.toString().trim()))));
  const url = `http://127.0.0.1:${port}`;
  const view = async () => (await (await fetch(`${url}/api/queue`)).json()) as { holder: QueueHolder | null; waiting: QueueHolder[] };
  return {
    env: commandCenterAt(port),
    url,
    view,
    size: async () => { const v = await view(); return (v.holder ? 1 : 0) + v.waiting.length; },
    hold: async (pid, label = "a held build") => {
      await fetch(`${url}/api/queue/requests`, { method: "POST", body: JSON.stringify({ pid, label, repo: "/somewhere", at: new Date(Date.now() - 5_000).toISOString() }) });
    },
    close: () => child.kill(),
  };
}
