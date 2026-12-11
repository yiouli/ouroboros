// Postgres through psql, as hello-stack does: SQL goes in on stdin, where psql interpolates :'vars'.
import { execFile } from "node:child_process";

export function psql(sql: string, vars: Record<string, string> = {}): Promise<string> {
  const args = ["-X", "-A", "-t", "-v", "ON_ERROR_STOP=1"];
  for (const [k, v] of Object.entries(vars)) args.push("-v", `${k}=${v}`);
  return new Promise((resolve, reject) => {
    const child = execFile("psql", [...args, "-f", "-"], (err, out, errOut) => (err ? reject(new Error(errOut.trim())) : resolve(out.trim())));
    child.stdin!.end(sql);
  });
}
