import { log } from "../log.js";
import { deriveKeys } from "./keys.js";

/** Where `createApp()` keeps the kit's per-app state on `app.locals`. */
export const KIT = Symbol.for("8loop.app-kit");

/**
 * @typedef {object} AuthContext
 * @property {{ issuer: string, clientId: string, tenantId: string, hookSecret?: string, sessionSecret: string }} config
 * @property {{ session: Uint8Array, media: Uint8Array }} keys
 * @property {import("pino").Logger} logger
 * @property {() => number} now  milliseconds
 */

/**
 * The context of the app serving `req`: the one `createApp()` stored, else one read from the env,
 * for a route mounted on an Express app the kit did not make.
 *
 * @param {import("express").Request} req
 * @returns {AuthContext}
 */
export function contextOf(req) {
  const stored = req.app?.locals?.[KIT];
  if (stored) return stored;
  return envContext();
}

/** @returns {AuthContext} */
function envContext() {
  const env = process.env;
  return {
    config: {
      issuer: (env.OIDC_ISSUER ?? "").replace(/\/+$/, ""),
      clientId: env.OIDC_CLIENT_ID ?? "",
      tenantId: env.TENANT_ID ?? "",
      hookSecret: env.HOOK_SECRET,
      sessionSecret: env.SESSION_SECRET ?? "",
    },
    get keys() {
      return deriveKeys(env.SESSION_SECRET ?? "");
    },
    logger: log,
    now: Date.now,
  };
}
