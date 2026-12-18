/**
 * The 8loop API client. It authenticates as the app, with the tenant API key in
 * `EIGHTLOOP_API_KEY`, on the tenant's own host (the origin of `OIDC_ISSUER`; under
 * `APP_ENV=development`, where `OIDC_ISSUER` is the local signer, `EIGHTLOOP_API_ORIGIN`). It never carries a
 * user's credentials: the user's OIDC tokens hold no 8loop authority and are not forwarded, so a
 * caller cannot set `Authorization` or `Cookie`, and a URL can only be a path on the tenant's host.
 */

import { isIPv4 } from "node:net";

const DEFAULT_TIMEOUT_MS = 30_000;
const API_PREFIX = "/api/v1";
const FORBIDDEN_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"]);

/** A non-2xx answer from 8loop, carrying its status and the first error's `code`. */
export class EightloopError extends Error {
  /**
   * @param {string} message
   * @param {{ status: number, code?: string, errors?: Array<{ message?: string, code?: string, field?: string | null, context?: unknown }> }} details
   */
  constructor(message, { status, code, errors = [] }) {
    super(message);
    this.name = "EightloopError";
    this.status = status;
    this.code = code;
    this.errors = errors;
  }
}

/**
 * @typedef {{
 *   query?: Record<string, string | number | boolean | undefined | null>,
 *   body?: unknown,
 *   headers?: HeadersInit,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 * }} RequestOptions
 *
 * @typedef {{
 *   request(method: string, path: string, options?: RequestOptions): Promise<any>,
 *   get(path: string, options?: RequestOptions): Promise<any>,
 *   post(path: string, body?: unknown, options?: RequestOptions): Promise<any>,
 *   put(path: string, body?: unknown, options?: RequestOptions): Promise<any>,
 *   patch(path: string, body?: unknown, options?: RequestOptions): Promise<any>,
 *   delete(path: string, options?: RequestOptions): Promise<any>,
 * }} EightloopClient
 */

/**
 * @param {{ apiKey?: string, issuer?: string, fetch?: typeof globalThis.fetch, timeoutMs?: number }} [config]
 *   Each value defaults to the environment at the time of the call: `EIGHTLOOP_API_KEY`, and
 *   `OIDC_ISSUER` (`EIGHTLOOP_API_ORIGIN` under `APP_ENV=development`).
 * @returns {EightloopClient}
 */
export function createEightloopClient(config = {}) {
  /** @type {EightloopClient["request"]} */
  async function request(method, path, options = {}) {
    const apiKey = config.apiKey ?? process.env.EIGHTLOOP_API_KEY;
    if (!apiKey) throw new Error("EIGHTLOOP_API_KEY is not set; add it to app.yaml's secrets and set it in Secret Manager");
    const url = buildUrl(config.issuer ?? tenantOrigin(process.env), path, options.query);

    const headers = new Headers(options.headers);
    for (const name of headers.keys()) {
      if (FORBIDDEN_HEADERS.has(name)) {
        throw new Error(`the 8loop client sends only the app's API key; it does not take the ${name} header`);
      }
    }
    headers.set("authorization", `Bearer ${apiKey}`);
    headers.set("accept", "application/json");
    let body;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers.set("content-type", "application/json");
    }

    const timeout = AbortSignal.timeout(options.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const doFetch = config.fetch ?? globalThis.fetch;
    // A redirect would take the key to wherever it points.
    const res = await doFetch(url, { method: method.toUpperCase(), headers, body, signal, redirect: "error" });

    const text = await res.text();
    let parsed;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (res.ok) throw new Error(`8loop answered ${res.status} to ${method.toUpperCase()} ${url.pathname} with a body that is not JSON`);
        parsed = undefined;
      }
    }
    if (!res.ok) {
      const errors = Array.isArray(parsed?.errors) ? parsed.errors : [];
      const code = errors[0]?.code;
      throw new EightloopError(`8loop answered ${res.status}${code ? ` ${code}` : ""} to ${method.toUpperCase()} ${url.pathname}`, {
        status: res.status,
        code,
        errors,
      });
    }
    return parsed;
  }

  return {
    request,
    get: (path, options) => request("GET", path, options),
    post: (path, body, options) => request("POST", path, { ...options, body }),
    put: (path, body, options) => request("PUT", path, { ...options, body }),
    patch: (path, body, options) => request("PATCH", path, { ...options, body }),
    delete: (path, options) => request("DELETE", path, options),
  };
}

/**
 * Where the tenant's 8loop is. Only a development run reads `EIGHTLOOP_API_ORIGIN`, so a deployed
 * app's key goes nowhere but the host it was issued for.
 * @param {NodeJS.ProcessEnv} env
 */
function tenantOrigin(env) {
  if (env.APP_ENV !== "development") return env.OIDC_ISSUER;
  if (!env.EIGHTLOOP_API_ORIGIN) {
    throw new Error("EIGHTLOOP_API_ORIGIN is not set; under APP_ENV=development OIDC_ISSUER is the local signer, so set it to the tenant's 8loop origin");
  }
  return env.EIGHTLOOP_API_ORIGIN;
}

/**
 * The URL on the tenant's host. A path under `/api/` is taken as written; any other is under
 * `/api/v1`. Anything that could name another host is refused.
 * @param {string | undefined} issuer
 * @param {string} path
 * @param {RequestOptions["query"]} query
 */
function buildUrl(issuer, path, query) {
  if (!issuer) throw new Error("OIDC_ISSUER is not set; it is the tenant's 8loop origin");
  const issuerUrl = new URL(issuer);
  if (issuerUrl.protocol !== "https:" && !(issuerUrl.protocol === "http:" && isLoopback(issuerUrl.hostname))) {
    throw new Error(`the 8loop client sends the API key only over https, not to ${issuerUrl.origin}`);
  }
  const origin = issuerUrl.origin;
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    throw new Error(`the 8loop client takes a path on the tenant's host, such as /agents/, not ${JSON.stringify(path)}`);
  }
  const url = new URL(path.startsWith("/api/") ? path : `${API_PREFIX}${path}`, origin);
  if (url.origin !== origin) throw new Error(`the 8loop client takes a path on the tenant's host, not ${JSON.stringify(path)}`);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.append(k, String(v));
  }
  return url;
}

/** @param {string} hostname */
function isLoopback(hostname) {
  return hostname === "localhost" || hostname.endsWith(".localhost") || (isIPv4(hostname) && hostname.startsWith("127.")) || hostname === "[::1]";
}

/** The app's client, reading `EIGHTLOOP_API_KEY` and `OIDC_ISSUER` at each call. */
export const eightloop = createEightloopClient();
