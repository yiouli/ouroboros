/**
 * The token an MCP server acts with. PIXIE_ENV_TOKEN wins when set. Otherwise the server reads the
 * CLI token once, only to mint an agent-scoped token for the operator (envs: own, verbs: agent),
 * and then drops the CLI client, so no tool call ever runs with admin verbs.
 */
import { readFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { EnvdClient, IpcError, type Method, type Params, type Progress } from "../protocol/ipc.js";

export interface TokenSource {
  env?: NodeJS.ProcessEnv;
  socket: string;
  cliToken: string;
  /** The operator, whose envs an agent-scoped token may see. */
  owner?: () => string;
  connect?: (socket: string, token: string) => Promise<Pick<EnvdClient, "call" | "close">>;
}

export async function agentToken(src: TokenSource): Promise<string> {
  const env = src.env ?? process.env;
  if (env.PIXIE_ENV_TOKEN) return env.PIXIE_ENV_TOKEN;
  const cli = readFileSync(src.cliToken, "utf8").trim();
  const connect = src.connect ?? ((socket, token) => EnvdClient.connect(socket, token, "mcp"));
  const owner = (src.owner ?? (() => loadConfig().owner))();
  const admin = await connect(src.socket, cli);
  try {
    const minted = await admin.call("admin.tokenMint", { scope: { principal: `user:${owner}`, envs: "own", verbs: "agent" }, ttlHours: 24 });
    return (minted as { token: string }).token;
  } finally {
    admin.close();
  }
}

type Call = (method: Method, params: Params[Method], onProgress?: (p: Progress) => void) => Promise<unknown>;
type Client = { call: Call; close?(): void };

/** A failure that means the connection is gone, as opposed to a tool call envd answered with an error. */
const connectionLost = (err: unknown) => !(err instanceof IpcError) || (err.code === "internal" && /closed the connection/.test(err.message));

/**
 * The MCP server's way to envd: connects on first use, so the server starts while envd restarts,
 * mints its token once, reconnects with it after a dropped connection, and mints a new one when
 * envd refuses it (it expires after a day).
 */
export function envdCaller(deps: { mint(): Promise<string>; connect(token: string): Promise<Client> }): Call {
  let token: Promise<string> | undefined;
  let client: Promise<Client> | null = null;
  const mint = () => (token ??= deps.mint().catch((err: unknown) => {
    token = undefined; // envd wasn't up yet: mint again on the next call
    throw err;
  }));
  const connect = async (): Promise<Client> => {
    try {
      return await deps.connect(await mint());
    } catch (err) {
      if (!(err instanceof IpcError && err.code === "unauthorized")) throw err;
      token = undefined;
      return deps.connect(await mint());
    }
  };
  return async (method, params, onProgress) => {
    const pending = (client ??= connect());
    let c: Client;
    try {
      c = await pending;
    } catch (err) {
      client = null;
      throw err;
    }
    try {
      return await c.call(method, params, onProgress);
    } catch (err) {
      if (connectionLost(err)) {
        client = null;
        c.close?.();
      }
      throw err;
    }
  };
}
