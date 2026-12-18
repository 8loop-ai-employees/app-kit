import { existsSync } from "node:fs";
import path from "node:path";

import express from "express";

/**
 * Paths the SPA fallback never answers: the kit's and the app's server routes, and Vite's build
 * output, so a tab still open on an older build gets a 404 for a chunk a deploy removed, not HTML.
 */
const SERVER_PREFIXES = ["/api/", "/auth/", "/hooks/", "/_platform/", "/health", "/assets/"];

/**
 * Serves the built SPA from `distDir`: its files, then `index.html` for any other GET that asks
 * for HTML, so the SPA's own routes (`/callback` among them) load on a reload. Everything under
 * `assets/` is cached for a year as Vite's hashed output, so a file copied from `public/` belongs
 * anywhere but `public/assets/`; `index.html` is revalidated on every load.
 *
 * @param {import("express").Express} app
 * @param {string} distDir
 * @param {import("pino").Logger} logger
 */
export function mountSpa(app, distDir, logger) {
  const indexFile = path.join(distDir, "index.html");
  if (!existsSync(indexFile)) {
    logger.warn({ distDir }, "spa.missing");
    return;
  }
  app.use(
    express.static(distDir, {
      index: false,
      setHeaders(res, file) {
        const relative = path.relative(distDir, file).split(path.sep).join("/");
        res.set("Cache-Control", relative.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache");
      },
    }),
  );
  // Middleware rather than a catch-all route: a route would set `req.route` on every request it
  // passes on, and the request line would then name a route for a 404.
  app.use((req, res, next) => {
    // Lowercased, as Express matches routes; `/health` is one path, the others whole directories.
    const requestPath = req.path.toLowerCase();
    const reserved = SERVER_PREFIXES.some(
      (prefix) => requestPath === prefix.replace(/\/$/, "") || (prefix.endsWith("/") && requestPath.startsWith(prefix)),
    );
    if ((req.method !== "GET" && req.method !== "HEAD") || reserved || !req.accepts("html")) {
      next();
      return;
    }
    res.set("Cache-Control", "no-cache");
    res.sendFile(indexFile);
  });
}
