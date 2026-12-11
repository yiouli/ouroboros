import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSettings } from "../src/config.js";
import { projectCommand, setupProject, slug, slugCommand } from "../src/setup/project.js";

const settingsFile = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cc-setup-project-")));
  const dir = join(root, "pixie-swe");
  mkdirSync(dir);
  const path = join(root, "config.yaml");
  writeFileSync(path, "# the operator's note stays\nslack:\n  app_token: env:SLACK_APP_TOKEN\n  bot_token: env:SLACK_BOT_TOKEN\n  team_id: T1\nowners: [UALICE]\n");
  return { root, dir, path };
};

describe("setup slug", () => {
  it("makes the slug from the folder's name", () => {
    expect(slug("/home/me/Pixie SWE (main)")).toBe("pixie-swe-main");
    expect(slug("/x/!!!")).toBe("project");
  });

  it("says whether the folder is a project already", () => {
    const { dir, path } = settingsFile();
    return (async () => {
      expect(await slugCommand({ configPath: path }, dir)).toEqual({ slug: "pixie-swe", dir, project: null });
      setupProject({ dir }, { settingsPath: path, applied: () => {} });
      expect((await slugCommand({ configPath: path }, dir)).project).toEqual({ name: "pixie-swe", dir });
    })();
  });
});

/** A git repository at `dir` with one commit, and a linked worktree of it beside it. */
const repoWithWorktree = (root: string, dir: string) => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  mkdirSync(join(dir, "pkg", "api"), { recursive: true });
  writeFileSync(join(dir, "pkg", "api", "x"), "x");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  const worktree = join(root, "pixie-swe-wt");
  git("worktree", "add", "-q", worktree);
  return worktree;
};

describe("a worktree or a subfolder of a project", () => {
  it("is that project to setup slug, which names its folder", async () => {
    const { root, dir, path } = settingsFile();
    const worktree = repoWithWorktree(root, dir);
    writeFileSync(path, readFileSync(path, "utf8") + `projects:\n  - { dir: ${dir}, channel: C0DEMO }\n`);
    for (const folder of [worktree, join(dir, "pkg", "api"), join(worktree, "pkg")]) {
      expect(await slugCommand({ configPath: path }, folder)).toMatchObject({ project: { dir } });
    }
  });

  it("is no project of its own: setup project answers already_project and writes nothing", () => {
    const { root, dir, path } = settingsFile();
    const worktree = repoWithWorktree(root, dir);
    writeFileSync(path, readFileSync(path, "utf8") + `projects:\n  - { dir: ${dir} }\n`);
    for (const request of [{ dir: worktree }, { dir: join(dir, "pkg") }]) {
      expect(setupProject(request, { settingsPath: path, applied: () => {} })).toEqual({
        ok: false,
        error: "already_project",
        detail: expect.stringContaining(dir),
        used_by: dir,
      });
    }
    expect(loadSettings(path).config.projects.map((p) => p.dir)).toEqual([dir]);
  });

  it("leaves another repository's folder, and a sibling folder, free to be projects", async () => {
    const { root, dir, path } = settingsFile();
    repoWithWorktree(root, dir);
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(path, readFileSync(path, "utf8") + `projects:\n  - { dir: ${dir} }\n`);
    expect(await slugCommand({ configPath: path }, other)).toMatchObject({ project: null });
    expect(await slugCommand({ configPath: path }, join(root, "pixie-swe-other"))).toMatchObject({ project: null });
  });
});

describe("setup project in the service", () => {
  it("writes the folder as a project, keeping the file's comments, and has the service apply it", () => {
    const { dir, path } = settingsFile();
    let applied = 0;
    expect(setupProject({ dir }, { settingsPath: path, applied: () => void applied++ })).toEqual({ ok: true, dir });
    expect(applied).toBe(1);
    expect(loadSettings(path).config.projects).toEqual([{ dir, name: "pixie-swe" }]);
    expect(readFileSync(path, "utf8")).toContain("# the operator's note stays");
  });

  it("removes a project", () => {
    const { dir, path } = settingsFile();
    setupProject({ dir }, { settingsPath: path, applied: () => {} });
    expect(setupProject({ dir, remove: true }, { settingsPath: path, applied: () => {} })).toEqual({ ok: true, removed: true });
    expect(loadSettings(path).config.projects).toEqual([]);
  });
});

let server: Server | undefined;
afterEach(() => server?.close());

describe("setup project, the command", () => {
  it("asks the running service with the admin token, and says not_running when nothing answers", async () => {
    const { root, dir, path } = settingsFile();
    writeFileSync(path, `${readFileSync(path, "utf8")}web:\n  port: 1\n`);
    writeFileSync(join(root, "admin.token"), "secret-admin\n", { mode: 0o600 });
    await expect(projectCommand({ stateDir: root, configPath: path }, { dir })).rejects.toMatchObject({ code: "not_running" });

    const seen: { auth?: string; body?: unknown } = {};
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.auth = req.headers.authorization;
        seen.body = JSON.parse(body);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: false, error: "already_project", detail: "part of /w", used_by: "/w" }));
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    writeFileSync(path, readFileSync(path, "utf8").replace("port: 1", `port: ${port}`));
    await expect(projectCommand({ stateDir: root, configPath: path }, { dir })).rejects.toMatchObject({ code: "already_project", details: { used_by: "/w" } });
    expect(seen).toEqual({ auth: "Bearer secret-admin", body: { dir } });
  });

  it("says starting, not not_running, when the service is slow to answer", async () => {
    const { root, dir, path } = settingsFile();
    // Accepts the request and never answers, as a service busy applying the settings might.
    server = createServer(() => {});
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    writeFileSync(path, `${readFileSync(path, "utf8")}web:\n  port: ${port}\n`);
    writeFileSync(join(root, "admin.token"), "secret-admin\n", { mode: 0o600 });
    await expect(projectCommand({ stateDir: root, configPath: path }, { dir }, { timeoutMs: 300 })).rejects.toMatchObject({ code: "starting" });
  });

  it("says starting, not not_running, while the service answers but its chat side isn't up yet", async () => {
    const { root, dir, path } = settingsFile();
    server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version: "0.0.0" }));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    writeFileSync(path, `${readFileSync(path, "utf8")}web:\n  port: ${port}\n`);
    // No admin token yet: the chat side writes it once it starts.
    const answer = projectCommand({ stateDir: root, configPath: path }, { dir });
    await expect(answer).rejects.toMatchObject({ code: "starting" });
    await expect(answer).rejects.toThrow(/setup verify/);
  });
});
