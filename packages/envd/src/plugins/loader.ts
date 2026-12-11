/**
 * Loads each project's plugin (design §5.10). Plugins come only from the operator's state dir, never
 * the worktree (ADR 0005). Loading follows slack-relay's rules.ts: a dynamic import with a
 * cache-busting query, hot reload on save, and a broken edit keeps the last working version.
 */
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NeedsHuman, noPlugins, type EnvPlugin, type PluginContext, type PluginHost, type PluginLogger } from "./api.js";

export interface PluginSource { project: string; file: string }

export interface FilePluginHostOptions {
  /** Plugins must resolve inside this directory (~/.pixie-env). */
  stateDir: string;
  secret: (ref: string) => Promise<string | null>;
  log: PluginLogger & { child?(f: Record<string, unknown>): PluginLogger };
  debounceMs?: number;
  /**
   * The directory whose node_modules/@pixie/envd links to envd's own package, so a plugin's
   * `import … from "@pixie/envd/plugin"` resolves wherever envd is installed (design §5.10). It must be an
   * ancestor of every plugin, and never a directory something else prunes: the executor's profile copy keeps only
   * the bucket's files, so the executor passes its home. Defaults to stateDir.
   */
  modulesDir?: string;
  /** The package that link names; envd's own by default. */
  packageRoot?: string;
}

/** envd's own package root (the directory holding its package.json), from src/plugins or dist/plugins alike. */
export const ENVD_PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * The bundled envd (plugins/ouroboros/bin/envd, copied to ~/.ouroboros/tools/envd/<version>-<hash>) has no package folder
 * to link to. There the loader writes a small @pixie/envd package whose ./plugin hands out the running envd's own
 * plugin API through this global, so a plugin's NeedsHuman is the class envd checks with instanceof.
 */
const API_KEY = Symbol.for("@pixie/envd/plugin");
const g = globalThis as Record<symbol, unknown>;
g[API_KEY] ??= { NeedsHuman, noPlugins };
const SHIM: Record<string, string> = {
  "package.json": `${JSON.stringify({ name: "@pixie/envd", type: "module", exports: { "./plugin": "./plugin.mjs" } })}\n`,
  "plugin.mjs": [
    "// Written by envd's plugin loader: the running envd's plugin API (packages/envd/src/plugins/loader.ts).",
    'const api = globalThis[Symbol.for("@pixie/envd/plugin")];',
    'if (!api) throw new Error("@pixie/envd/plugin is served only inside a running envd");',
    "export const NeedsHuman = api.NeedsHuman;",
    "export const noPlugins = api.noPlugins;",
    "",
  ].join("\n"),
};

function isEnvdPackage(dir: string): boolean {
  try { return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name === "@pixie/envd"; } catch { return false; }
}

export class FilePluginHost implements PluginHost {
  private readonly loaded = new Map<string, { file: string; plugin: EnvPlugin }>();
  private readonly errors = new Map<string, string>();
  private readonly watchers: FSWatcher[] = [];

  constructor(private readonly opts: FilePluginHostOptions) {}

  get(project: string): EnvPlugin | null {
    return this.loaded.get(project)?.plugin ?? null;
  }

  /** The last load error per project, for `doctor` and status. */
  error(project: string): string | undefined {
    return this.errors.get(project);
  }

  context(project: string): PluginContext {
    const log = this.opts.log.child?.({ plugin: project }) ?? this.opts.log;
    return {
      log,
      fetch: globalThis.fetch,
      secret: async (ref) => {
        const v = await this.opts.secret(ref);
        if (v === null) throw new Error(`secret ${ref} has no value`);
        return v;
      },
    };
  }

  /** Loads (or reloads) one project's plugin. On failure the previous version stays loaded. */
  async load(src: PluginSource): Promise<boolean> {
    try {
      const file = this.checkPath(src.file);
      this.linkEnvd();
      const url = pathToFileURL(file);
      url.searchParams.set("v", `${Date.now()}-${Math.random().toString(36).slice(2)}`);
      const mod = (await import(url.href)) as { default?: unknown };
      const plugin = validate(mod.default, file);
      this.loaded.set(src.project, { file, plugin });
      this.errors.delete(src.project);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errors.set(src.project, msg);
      this.opts.log.error("plugin load failed; keeping the previous version", { project: src.project, error: msg });
      return false;
    }
  }

  /** Loads every plugin and reloads each when its file is saved. */
  async start(sources: PluginSource[]): Promise<void> {
    for (const s of sources) {
      if (existsSync(s.file)) await this.load(s);
      else {
        this.errors.set(s.project, `${s.file} does not exist`);
        // Watch for its first save too: a plugin written after envd starts loads without a restart.
        if (!resolve(s.file).startsWith(resolve(this.opts.stateDir) + sep)) continue;
        mkdirSync(dirname(s.file), { recursive: true, mode: 0o700 });
      }
      let timer: NodeJS.Timeout | undefined;
      // The directory, not the file: editors that save by renaming replace the inode a file watch follows.
      // Reloading on save is a convenience: a machine out of file watchers (ENOSPC) still runs the plugin as loaded.
      let w: FSWatcher;
      try {
        w = watch(dirname(s.file), (_e, name) => {
          if (name && String(name) !== basename(s.file)) return;
          clearTimeout(timer);
          timer = setTimeout(() => void this.load(s), this.opts.debounceMs ?? 100);
        });
      } catch (err) {
        this.opts.log.warn("can't watch the plugin for changes; it reloads only when envd restarts", { project: s.project, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      w.on("error", () => {});
      this.watchers.push(w);
    }
  }

  stop(): void {
    for (const w of this.watchers.splice(0)) w.close();
  }

  /**
   * node_modules/@pixie/envd under modulesDir, made or corrected before each load: a link to envd's package, or,
   * when envd runs as the bundle and has no package, the small package that serves the running envd's plugin API.
   */
  private linkEnvd(): void {
    const target = resolve(this.opts.packageRoot ?? ENVD_PACKAGE_ROOT);
    const link = join(this.opts.modulesDir ?? this.opts.stateDir, "node_modules", "@pixie", "envd");
    if (!isEnvdPackage(target)) return writeShim(link);
    try { if (resolve(dirname(link), readlinkSync(link)) === target) return; } catch { /* missing, or not a link */ }
    mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
    const tmp = `${link}.${process.pid}.tmp`;
    rmSync(tmp, { force: true });
    symlinkSync(target, tmp, "dir");
    renameSync(tmp, link);
  }

  private checkPath(file: string): string {
    const real = realpathSync(file);
    const root = realpathSync(this.opts.stateDir);
    if (!real.startsWith(root + sep)) throw new Error(`plugins must live in ${root}; ${file} resolves to ${real}`);
    if (!/\.(ts|mts|js|mjs)$/.test(real)) throw new Error(`${file}: plugins are .ts, .mts, .js or .mjs files`);
    return real;
  }
}

/** Writes the plugin API package at `dir`, replacing a link or an older copy; leaves a current one alone. */
function writeShim(dir: string): void {
  const current = Object.entries(SHIM).every(([name, text]) => {
    try { return readFileSync(join(dir, name), "utf8") === text; } catch { return false; }
  });
  if (current) return;
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  const tmp = `${dir}.${process.pid}.tmp`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { mode: 0o700 });
  for (const [name, text] of Object.entries(SHIM)) writeFileSync(join(tmp, name), text, { mode: 0o600 });
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
}

const HOOKS = ["beforeSync", "afterReady", "onVerifyResult"] as const;

/** Plugins are plain JS at runtime; check the shape instead of trusting the types. */
function validate(v: unknown, file: string): EnvPlugin {
  if (!v || typeof v !== "object") throw new Error(`${file} must \`export default { name, …hooks }\``);
  const p = v as Record<string, unknown>;
  if (typeof p.name !== "string" || !p.name) throw new Error(`${file}: the plugin needs a name`);
  for (const h of HOOKS) if (p[h] !== undefined && typeof p[h] !== "function") throw new Error(`${file}: ${h} must be a function`);
  return p as unknown as EnvPlugin;
}
