/**
 * `pixie-env secret set NAME`'s value: asked for with a hidden prompt when stdin is a terminal, read whole from a
 * pipe otherwise, and refused when empty.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CliIo, ENVD_WAIT_MS, parseArgs, readSecretValue, runCli, secretCall } from "../src/cli.js";
import { statePaths } from "../src/daemon.js";
import { silentLogger } from "../src/log.js";
import { listen } from "../src/server.js";
import { harness } from "./fakes.js";

const saved = { pixie: process.env.PIXIE_ENV_HOME, token: process.env.PIXIE_ENV_TOKEN };
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((f) => f());
  for (const [k, v] of [["PIXIE_ENV_HOME", saved.pixie], ["PIXIE_ENV_TOKEN", saved.token]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** A state dir with no token and no daemon. */
function noEnvd() {
  process.env.PIXIE_ENV_HOME = mkdtempSync(join(tmpdir(), "pixie-secret-"));
  delete process.env.PIXIE_ENV_TOKEN;
}

/** A daemon's socket and token in a fresh state dir, serving the harness's API. */
async function served() {
  const h = harness({});
  const state = mkdtempSync(join(tmpdir(), "pixie-secret-"));
  const paths = statePaths(state);
  const server = await listen(h.api, paths.socket, silentLogger);
  cleanup.push(() => server.close());
  writeFileSync(paths.cliToken, h.api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token + "\n");
  process.env.PIXIE_ENV_HOME = state;
  delete process.env.PIXIE_ENV_TOKEN;
}

/** A stand-in terminal: a stdin that says it is a TTY and records raw mode, and the stderr the prompt goes to. */
function terminal() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const shown: string[] = [];
  const stderr = new PassThrough();
  stderr.on("data", (c) => shown.push(c.toString()));
  return { stdin, stderr, shown: () => shown.join("") };
}

const io = (extra: Partial<CliIo>): CliIo & { errs: string[] } => {
  const errs: string[] = [];
  return { out: () => {}, err: (s) => errs.push(s), errs, ...extra };
};

describe("pixie-env secret set's value", () => {
  it("on a terminal, prompts on stderr, reads one line with echo off and never writes the value", async () => {
    const t = terminal();
    const read = readSecretValue("API_KEY", io({ stdin: t.stdin, stderr: t.stderr }));
    t.stdin.write("s3cr");
    t.stdin.write("ex\u007ft\r");
    expect((await read).toString()).toBe("s3cret");
    expect(t.shown()).toBe("API_KEY: \n");
    expect(t.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    const call = secretCall(parseArgs(["set", "API_KEY"]), "/wt", Buffer.from("s3cret"));
    expect(call).toEqual({ method: "secret.set", params: { worktree: "/wt", name: "API_KEY", value: Buffer.from("s3cret").toString("base64") } });
  });

  it("on a terminal, checks the token and reaches envd before prompting", async () => {
    noEnvd();
    const t = terminal();
    const cli = io({ stdin: t.stdin, stderr: t.stderr });
    expect(await runCli(["secret", "set", "API_KEY"], cli)).toBe(2);
    expect(cli.errs[0]).toMatch(/^no token: /);
    expect(t.shown()).toBe("");
    expect(t.stdin.setRawMode).not.toHaveBeenCalled();

    process.env.PIXIE_ENV_TOKEN = "some-token";
    const unreachable = io({ stdin: t.stdin, stderr: t.stderr });
    expect(await runCli(["secret", "set", "API_KEY"], unreachable)).toBe(1);
    expect(unreachable.errs[0]).toMatch(/^cannot reach envd at /);
    expect(t.shown()).toBe("");
  });

  it("on a terminal, refuses an empty answer before the call", async () => {
    await served();
    const t = terminal();
    const cli = io({ stdin: t.stdin, stderr: t.stderr });
    const code = runCli(["secret", "set", "API_KEY"], cli);
    await vi.waitFor(() => expect(t.shown()).toBe("API_KEY: "));
    t.stdin.write("\r");
    expect(await code).toBe(2);
    expect(cli.errs).toEqual(["no value given; API_KEY is not set"]);
    expect(t.shown()).toBe("API_KEY: \n");
  });

  it("on a terminal, Ctrl-C cancels", async () => {
    const t = terminal();
    const read = readSecretValue("API_KEY", io({ stdin: t.stdin, stderr: t.stderr }));
    t.stdin.write("abc\u0003");
    await expect(read).rejects.toThrow("cancelled; no secret set");
  });

  it("from a pipe, reads the whole value with no prompt, dropping one trailing newline", async () => {
    const stderr = new PassThrough();
    const shown: string[] = [];
    stderr.on("data", (c) => shown.push(c.toString()));
    const value = await readSecretValue("API_KEY", io({ stdin: Readable.from([Buffer.from("piped-value\n")]), stderr }));
    expect(shown).toEqual([]);
    const call = secretCall(parseArgs(["set", "API_KEY"]), "/wt", value);
    expect(Buffer.from((call.params as { value: string }).value, "base64").toString()).toBe("piped-value");
  });

  it("from an empty pipe, is refused before the call", async () => {
    await served();
    const cli = io({ stdin: Readable.from([]) });
    expect(await runCli(["secret", "set", "API_KEY"], cli)).toBe(2);
    expect(cli.errs[0]).toMatch(/^no value on stdin; run pixie-env secret set API_KEY in a terminal/);
  });
});

describe("pixie-env secret's wait for envd", () => {
  it("gives up after its limit when envd accepts the connection and never answers, naming envd's log", async () => {
    const state = mkdtempSync(join(tmpdir(), "pixie-secret-"));
    const paths = statePaths(state);
    const held: Socket[] = [];
    const silent = createServer((s) => void held.push(s));
    await new Promise<void>((r) => silent.listen(paths.socket, r));
    cleanup.push(() => { held.forEach((s) => s.destroy()); silent.close(); });
    writeFileSync(paths.cliToken, "some-token\n");
    process.env.PIXIE_ENV_HOME = state;
    delete process.env.PIXIE_ENV_TOKEN;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanup.push(() => vi.useRealTimers());
    const cli = io({});
    const code = runCli(["secret", "list", "--project", "shop"], cli);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(ENVD_WAIT_MS);
    expect(await code).toBe(1);
    expect(cli.errs).toEqual([`envd didn't answer within 55 s; its log is ${paths.log}`]);
  });
});
