/**
 * Where envd keeps its state (design section 4.4). Its own module, so the CLI, hooks and the browser
 * launcher read these paths without loading daemon.ts, which wires every runtime and the AWS SDK.
 */
import { join } from "node:path";

export function statePaths(stateDir: string) {
  return {
    config: join(stateDir, "config.yaml"),
    db: join(stateDir, "env.db"),
    socket: join(stateDir, "envd.sock"),
    pid: join(stateDir, "envd.pid"),
    log: join(stateDir, "envd.log"),
    cliToken: join(stateDir, "cli.token"),
    mcpToken: join(stateDir, "mcp.token"),
    envs: join(stateDir, "envs"),
    builds: join(stateDir, "builds"),
    builder: join(stateDir, "builder", "local"),
    evidence: join(stateDir, "evidence"),
    projects: join(stateDir, "projects"),
  };
}
