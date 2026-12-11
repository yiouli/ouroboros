/** Fields a log line carries. */
export interface LogFields {
  session_id?: string;
  slack_event_id?: string;
  [key: string]: unknown;
}

/** The logger the Slack transport writes to; the command center passes its own. */
export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}
