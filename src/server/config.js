import path from "node:path";

import { MIN_SECRET_LENGTH } from "../auth/keys.js";

/** Every request body the kit reads is capped here; the load balancer does not cap bodies. */
export const BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * @typedef {object} KitConfig
 * @property {string} issuer          OIDC issuer, no trailing slash
 * @property {string} issuerOrigin
 * @property {string} clientId
 * @property {string} tenantId
 * @property {string | undefined} publicUrl
 * @property {string} sessionSecret
 * @property {string | undefined} hookSecret
 * @property {string | undefined} appEnv
 * @property {number} port
 * @property {string} distDir
 */

/**
 * The kit's configuration: each value from `options`, else from the env the platform sets.
 *
 * @param {Record<string, any>} [options]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {KitConfig}
 */
export function readConfig(options = {}, env = process.env) {
  const issuerRaw = options.issuer ?? env.OIDC_ISSUER;
  const clientId = options.clientId ?? env.OIDC_CLIENT_ID;
  const tenantId = options.tenantId ?? env.TENANT_ID;
  const sessionSecret = options.sessionSecret ?? env.SESSION_SECRET;
  const appEnv = options.appEnv ?? env.APP_ENV;

  const missing = [];
  if (!issuerRaw) missing.push("OIDC_ISSUER");
  if (!clientId) missing.push("OIDC_CLIENT_ID");
  if (tenantId === undefined || tenantId === null || tenantId === "") missing.push("TENANT_ID");
  if (!sessionSecret) missing.push("SESSION_SECRET");
  if (missing.length) throw new Error(`app-kit: missing ${missing.join(", ")}`);

  let issuerUrl;
  try {
    issuerUrl = new URL(issuerRaw);
  } catch {
    throw new Error("app-kit: OIDC_ISSUER is not a URL");
  }
  // A plain-http issuer is the local signer; anywhere but local development it would let a
  // network attacker swap the key set.
  if (issuerUrl.protocol !== "https:" && !(issuerUrl.protocol === "http:" && appEnv === "development")) {
    throw new Error("app-kit: OIDC_ISSUER must be https outside APP_ENV=development");
  }
  if (String(sessionSecret).length < MIN_SECRET_LENGTH) {
    throw new Error(`app-kit: SESSION_SECRET is shorter than ${MIN_SECRET_LENGTH} characters`);
  }

  const port = Number(options.port ?? env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("app-kit: PORT is not a port");

  return {
    issuer: String(issuerRaw).replace(/\/+$/, ""),
    issuerOrigin: issuerUrl.origin,
    clientId: String(clientId),
    tenantId: String(tenantId),
    publicUrl: (options.publicUrl ?? env.PUBLIC_URL)?.replace(/\/+$/, "") || undefined,
    sessionSecret: String(sessionSecret),
    hookSecret: options.hookSecret ?? env.HOOK_SECRET ?? undefined,
    appEnv,
    port,
    distDir: path.resolve(options.distDir ?? "dist"),
  };
}
