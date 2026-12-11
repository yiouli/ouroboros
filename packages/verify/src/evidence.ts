/**
 * The run's evidence folder: every file a runner writes or adopts goes through it, so the checks of
 * evidence-checks.ts know which files the run's own spawn wrote and which it copied in. Folders are
 * mode 0700 and files 0600, since a log can hold what a person would not post.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import type { EvidenceKind, RunEvidence } from "./run.js";

/** A redactor: the text made safe to post, and the kinds of secret still found in it. */
export type Redactor = (text: string) => { text: string; secrets: string[] };

/** A file of the folder. An adopted one keeps the time its source was last written, which the copy loses. */
export interface EvidenceEntry { kind: EvidenceKind; path: string; publish: boolean; origin: "written" | "adopted"; sourceMtimeMs?: number }

export class EvidenceFolder implements RunEvidence {
  readonly entries: EvidenceEntry[] = [];

  constructor(readonly dir: string, private readonly redact?: Redactor) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  write(kind: EvidenceKind, name: string, data: string | Uint8Array, publish = true): string {
    const path = normalize(name);
    if (path.startsWith("..") || path.startsWith("/")) throw new Error(`evidence file ${name} must stay inside the run's folder`);
    // A log is redacted as it is written; its check then reads whether a secret is still left.
    const body = kind === "log" && typeof data === "string" && this.redact ? this.redact(data).text : data;
    mkdirSync(dirname(join(this.dir, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, path), body, { mode: 0o600 });
    // The mode applies only to a new file, so one written over keeps its own until set.
    chmodSync(join(this.dir, path), 0o600);
    this.remember({ kind, path, publish, origin: "written" });
    return path;
  }

  adopt(kind: EvidenceKind, from: string, publish = true): string {
    let path = basename(from);
    for (let n = 2; this.entries.some((e) => e.path === path) || existsSync(join(this.dir, path)); n++) path = `${n}-${basename(from)}`;
    const sourceMtimeMs = statSync(from).mtimeMs;
    copyFileSync(from, join(this.dir, path));
    // A copy keeps its source's mode, which a target often leaves readable by others.
    chmodSync(join(this.dir, path), 0o600);
    this.remember({ kind, path, publish, origin: "adopted", sourceMtimeMs });
    return path;
  }

  /** A file the target wrote straight into the folder, such as one under `{out}`: kept where it is. */
  claim(kind: EvidenceKind, name: string, publish = true): string {
    const sourceMtimeMs = statSync(join(this.dir, name)).mtimeMs;
    chmodSync(join(this.dir, name), 0o600);
    this.remember({ kind, path: name, publish, origin: "adopted", sourceMtimeMs });
    return name;
  }

  private remember(e: EvidenceEntry): void {
    const at = this.entries.findIndex((x) => x.path === e.path);
    if (at >= 0) this.entries[at] = e; else this.entries.push(e);
  }
}
