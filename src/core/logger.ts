// Structured JSON logging: one JSON object per line. CloudWatch Logs Insights can then search
// by any field, e.g. every line for one correlationId across dispatcher, runner and alert.

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds these fields (e.g. correlationId) to every line it writes. */
  child(fields: LogFields): Logger;
}

export type LogWriter = (line: string) => void;

export function createLogger(baseFields: LogFields = {}, write: LogWriter = (line) => console.log(line)): Logger {
  const log = (level: LogLevel, msg: string, fields: LogFields = {}) => {
    const entry = { time: new Date().toISOString(), level, msg, ...baseFields, ...serializeErrors(fields) };
    write(JSON.stringify(entry));
  };
  return {
    debug: (msg, fields) => log("debug", msg, fields),
    info: (msg, fields) => log("info", msg, fields),
    warn: (msg, fields) => log("warn", msg, fields),
    error: (msg, fields) => log("error", msg, fields),
    child: (fields) => createLogger({ ...baseFields, ...fields }, write),
  };
}

/** A logger that writes nothing (for tests that do not care about logs). */
export const silentLogger: Logger = createLogger({}, () => {});

// JSON.stringify turns an Error into "{}", so copy the useful parts out first.
function serializeErrors(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = value instanceof Error ? { name: value.name, message: value.message } : value;
  }
  return out;
}
