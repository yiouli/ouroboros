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
