import pino from "pino";

/** Cloud Logging reads `severity`; pino's numeric `level` means nothing to it. */
const SEVERITY = {
  trace: "DEBUG",
  debug: "DEBUG",
  info: "INFO",
  warn: "WARNING",
  error: "ERROR",
  fatal: "CRITICAL",
};

/**
 * Paths pino replaces with "[redacted]". Each sensitive name is listed at the top level and one
 * level down, since pino's wildcards match a single level.
 */
export const REDACT = [
  "authorization",
  "cookie",
  "password",
  "token",
  "email",
  "secret",
  "*.authorization",
  "*.cookie",
  "*.password",
  "*.token",
  "*.email",
  "*.secret",
  "*.*.secret",
  "req.headers.authorization",
  "req.headers.cookie",
];

/** Database errors name the constraint, table and column they hit: kept, since they hold no values. */
const ERROR_FIELDS = ["code", "constraint", "table", "column"];

/** SQLSTATE class 22, data exception: its message quotes the value Postgres refused. */
const DATA_EXCEPTION = /^22[0-9A-Z]{3}$/;

/**
 * An error as a log line carries it: its type, message, stack and the fields above. pino's own
 * serializer copies every enumerable property, and a Postgres error's `detail` and `where` quote
 * the row's values, so they are left out. A data exception's message quotes the value too, so it is
 * replaced by its code, and its stack, which repeats the message, is left out.
 *
 * @param {unknown} err
 */
export function serializeError(err) {
  if (!(err instanceof Error)) return err;
  const code = /** @type {{ code?: unknown }} */ (err).code;
  const quotesValue = typeof code === "string" && DATA_EXCEPTION.test(code);
  /** @type {Record<string, unknown>} */
  const out = quotesValue
    ? { type: err.constructor?.name ?? "Error", message: `database data exception ${code}` }
    : { type: err.constructor?.name ?? "Error", message: err.message, stack: err.stack };
  for (const field of ERROR_FIELDS) {
    const value = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (err))[field];
    if (value !== undefined && value !== null) out[field] = value;
  }
  return out;
}

/**
 * @param {import("pino").DestinationStream} [destination]
 * @returns {import("pino").Logger}
 */
export function createLogger(destination) {
  return pino(
    {
      level: process.env.LOG_LEVEL || "info",
      base: undefined,
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT, censor: "[redacted]" },
      serializers: { err: serializeError },
      formatters: {
        level: (label) => ({ severity: SEVERITY[label] ?? "DEFAULT" }),
      },
    },
    destination,
  );
}

/**
 * The app's logger: JSON lines on stdout, one per call. Each line is written before the call returns:
 * pino's default writes on the event loop, so a job that blocks the loop would hold back its own
 * `job.started` until the watchdog killed the process, and lose it.
 */
export const log = createLogger(pino.destination({ dest: 1, sync: true }));
