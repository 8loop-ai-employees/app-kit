/**
 * The last handlers, after the app's routes and the SPA: a JSON 404, and an error handler that
 * answers JSON and never sends a stack.
 *
 * @param {import("express").Express} app
 * @param {import("pino").Logger} logger
 */
export function mountFinalHandlers(app, logger) {
  app.use((req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  /** @type {import("express").ErrorRequestHandler} */
  const onError = (error, req, res, next) => {
    const status = Number(error?.status ?? error?.statusCode);
    const known = Number.isInteger(status) && status >= 400 && status < 600 ? status : 500;
    if (known >= 500) {
      // @ts-ignore the kit's request logger adds `log`
      (req.log ?? logger).error({ err: error }, "request.failed");
    }
    if (res.headersSent) {
      // Not next(error): Express's default handler would print the raw error, which the line above
      // has already logged without the values a database error quotes.
      res.destroy();
      return;
    }
    const code = known === 413 ? "payload_too_large" : known >= 500 ? "internal_error" : error?.expose && error.type ? error.type : "bad_request";
    res.status(known).json({ error: code });
  };
  app.use(onError);
}
