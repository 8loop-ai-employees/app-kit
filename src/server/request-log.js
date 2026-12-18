import { randomUUID } from "node:crypto";

const TRACE_ID = /^([0-9a-f]{32})(?:\/|$)/i;

/**
 * The request's id: the trace id Google's front end puts in `X-Cloud-Trace-Context`, so a request
 * line and the load balancer's log of the same request share it; else a new one.
 *
 * @param {import("express").Request} req
 */
function requestIdOf(req) {
  const match = TRACE_ID.exec(req.get("x-cloud-trace-context") ?? "");
  return match ? match[1].toLowerCase() : randomUUID();
}

/**
 * One `request` line per request, written when the response is done, in the shape the platform's
 * saved queries read: `req: { id, method, path, route? }`, `status`, and `responseTime` in
 * milliseconds. Never the client's address, and never the query string, which may carry a signed
 * URL's `sig`. `req.log` is a child logger that stamps `req: { id }` on whatever the app logs for
 * the request, so one request's lines are found by `jsonPayload.req.id`.
 *
 * @param {import("pino").Logger} logger
 * @returns {import("express").RequestHandler}
 */
export function requestLog(logger) {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    const requestId = requestIdOf(req);
    // @ts-ignore the kit adds `id` and `log` to the request
    req.id = requestId;
    // @ts-ignore
    req.log = logger.child({ req: { id: requestId } });
    res.set("X-Request-Id", requestId);

    let written = false;
    const write = () => {
      if (written) return;
      written = true;
      /** @type {{ id: string, method: string, path: string, route?: string }} */
      const fields = { id: requestId, method: req.method, path: req.originalUrl.split("?")[0] };
      if (req.route?.path !== undefined) fields.route = `${req.baseUrl}${req.route.path}`;
      const line = {
        req: fields,
        // A client gone before the headers got no status, whatever statusCode holds.
        ...(res.headersSent && { status: res.statusCode }),
        responseTime: Number((process.hrtime.bigint() - started) / 1000n) / 1000,
      };
      if (!res.writableFinished) {
        // @ts-ignore
        line.aborted = true;
      }
      // The error itself is logged at ERROR where it is caught; a 5xx line is a warning, so one
      // failure does not count twice towards the error-lines alert.
      if (res.statusCode >= 500) logger.warn(line, "request");
      else logger.info(line, "request");
    };
    res.once("finish", write);
    res.once("close", write);
    next();
  };
}
