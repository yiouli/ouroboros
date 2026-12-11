/** The error codes the setup skill acts on, plus `invalid_input` (bad flags) and `command_failed` (anything else). */
export type SetupError =
  | "slack_cli_missing"
  | "ticket_invalid"
  | "not_member"
  | "config_exists"
  | "approval_required"
  | "not_authorized"
  | "service_failed"
  | "invalid_input"
  | "command_failed"
  // `setup project` (design §7.1)
  | "not_running"
  | "starting"
  | "already_project"
  // `setup update` (design §7.5)
  | "update_blocked"
  | "update_failed";

/** A setup step failed with a code the skill can act on. `details` are printed beside it; never a token. */
export class SetupFailure extends Error {
  constructor(
    readonly code: SetupError,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Prints a step's result: JSON with `--json`, otherwise `key: value` lines (and errors on stderr). Returns the exit code. */
export async function emit(step: string, json: boolean, run: () => Promise<Record<string, unknown>>, out: Output = defaultOutput): Promise<number> {
  try {
    const value = await run();
    const exit = typeof value.exit_code === "number" ? value.exit_code : 0;
    delete value.exit_code;
    if (json) out.stdout(JSON.stringify({ ok: true, ...value }) + "\n");
    else out.stdout(human(value));
    return exit;
  } catch (err) {
    const f = err instanceof SetupFailure ? err : new SetupFailure("command_failed", err instanceof Error ? err.message : String(err));
    if (json) out.stdout(JSON.stringify({ ok: false, error: f.code, message: f.message, ...f.details }) + "\n");
    else out.stderr(`command-center ${step}: ${f.message} (${f.code})\n`);
    return 1;
  }
}

export interface Output {
  stdout(s: string): void;
  stderr(s: string): void;
}

const defaultOutput: Output = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) };

function human(value: Record<string, unknown>): string {
  return Object.entries(value)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n")
    .concat("\n");
}
