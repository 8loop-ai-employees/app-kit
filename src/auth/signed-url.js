import { createHmac, timingSafeEqual } from "node:crypto";

import { contextOf } from "./context.js";
import { deriveKeys } from "./keys.js";

/** A signed URL is valid for at most 10 minutes. */
export const MAX_SIGNED_URL_TTL_SECONDS = 10 * 60;

const DEFAULT_TTL_SECONDS = 5 * 60;

/** RFC 3986 `pchar` and `/`, with `%` allowed only as the start of a percent-encoding. */
const PATH_CHAR = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/]$/;
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;
const EXP = /^[1-9][0-9]{0,15}$/;
const SIG = /^[A-Za-z0-9_-]{43}$/;

/**
 * The path exactly as it is signed and emitted: absolute and percent-encoded. A character that
 * needs encoding is encoded; an existing percent-encoding is kept as it is.
 *
 * @param {string} path
 * @returns {string}
 */
function canonicalPath(path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new Error("signUrl: the path must be absolute, starting with a single /");
  }
  if (path.includes("?") || path.includes("#")) throw new Error("signUrl: the path must have no query string");
  let out = "";
  for (let index = 0; index < path.length; index += 1) {
    const char = path[index];
    if (char === "%") {
      if (!/^[0-9A-Fa-f]{2}$/.test(path.slice(index + 1, index + 3))) {
        throw new Error("signUrl: the path has a malformed percent-encoding");
      }
      out += char;
    } else if (PATH_CHAR.test(char)) {
      out += char;
    } else {
      const codePoint = /** @type {number} */ (path.codePointAt(index));
      const whole = String.fromCodePoint(codePoint);
      out += encodeURIComponent(whole);
      index += whole.length - 1;
    }
  }
  if (out.split("/").some((segment) => DOT_SEGMENT.test(segment))) {
    throw new Error("signUrl: the path must have no dot segments");
  }
  return out;
}

/**
 * @param {Uint8Array} key
 * @param {string} path
 * @param {string} exp
 * @returns {Buffer}
 */
function mac(key, path, exp) {
  return createHmac("sha256", key).update(`media-url\n${path}\n${exp}`, "utf8").digest();
}

/**
 * `<path>?exp=<exp>&sig=<sig>`: a URL that `requireSignedUrl` accepts until `exp`, for what cannot
 * carry a bearer, such as `<audio src>`. The tag is made with the media-URL key, never the session
 * key. This one derives the key from `SESSION_SECRET`; an app that gives `createApp` its secret
 * signs with the `signUrl` that `createApp` returns, which uses the key `requireSignedUrl` checks.
 *
 * @param {string} path  absolute, with no query string and no dot segments
 * @param {number} [ttlSeconds]  at most 600
 * @param {{ secret?: string, now?: () => number }} [options]
 * @returns {string}
 */
export function signUrl(path, ttlSeconds = DEFAULT_TTL_SECONDS, { secret = process.env.SESSION_SECRET, now = Date.now } = {}) {
  return signUrlWithKey(deriveKeys(/** @type {string} */ (secret)).media, path, ttlSeconds, now);
}

/**
 * `signUrl` with the media-URL key already derived.
 *
 * @param {Uint8Array} key
 * @param {string} path
 * @param {number} [ttlSeconds]
 * @param {() => number} [now]
 * @returns {string}
 */
export function signUrlWithKey(key, path, ttlSeconds = DEFAULT_TTL_SECONDS, now = Date.now) {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_SIGNED_URL_TTL_SECONDS) {
    throw new Error(`signUrl: the ttl must be a whole number of seconds from 1 to ${MAX_SIGNED_URL_TTL_SECONDS}`);
  }
  const canonical = canonicalPath(path);
  const exp = String(Math.floor(now() / 1000) + ttlSeconds);
  const sig = mac(key, canonical, exp).toString("base64url");
  return `${canonical}?exp=${exp}&sig=${sig}`;
}

/**
 * Middleware: the request is a URL `signUrl` made, unexpired and unchanged. It refuses, with 401,
 * any query parameter besides exactly one `exp` and one `sig`, a changed path or `exp`, an `exp` that
 * has arrived, and an `exp` more than 10 minutes ahead.
 *
 * @type {import("express").RequestHandler}
 */
export function requireSignedUrl(req, res, next) {
  const ctx = contextOf(req);
  const reason = check(req.originalUrl, ctx.keys.media, ctx.now());
  if (reason) {
    ctx.logger.info({ reason }, "signed_url.refused");
    res.status(401).json({ error: "invalid_signed_url" });
    return;
  }
  next();
}

/**
 * @param {string} rawUrl  the request target, undecoded
 * @param {Uint8Array} key
 * @param {number} nowMs
 * @returns {string | null}  why it is refused, or null
 */
function check(rawUrl, key, nowMs) {
  const queryAt = rawUrl.indexOf("?");
  if (queryAt < 0) return "no_signature";
  const path = rawUrl.slice(0, queryAt);
  const pairs = rawUrl.slice(queryAt + 1).split("&");
  if (pairs.length !== 2) return "unexpected_parameters";
  /** @type {Record<string, string>} */
  const params = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq < 0) return "unexpected_parameters";
    const name = pair.slice(0, eq);
    if ((name !== "exp" && name !== "sig") || name in params) return "unexpected_parameters";
    params[name] = pair.slice(eq + 1);
  }
  const { exp, sig } = params;
  if (!EXP.test(exp) || !SIG.test(sig)) return "malformed";

  const expected = mac(key, path, exp);
  const presented = Buffer.from(sig, "base64url");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return "bad_signature";

  const nowSeconds = Math.floor(nowMs / 1000);
  const expSeconds = Number(exp);
  if (expSeconds <= nowSeconds) return "expired";
  if (expSeconds > nowSeconds + MAX_SIGNED_URL_TTL_SECONDS) return "too_far_ahead";
  return null;
}
