import { createRemoteJWKSet, jwtVerify } from "jose";

/** Google's published keys for the ID tokens Cloud Scheduler sends. */
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const GOOGLE_ISSUER = "https://accounts.google.com";

/** @type {ReturnType<typeof createRemoteJWKSet> | null} */
let googleKeys = null;

function defaultKeys() {
  googleKeys ??= createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
  return googleKeys;
}

/**
 * The audience the platform's tick job puts in its token: the app's public URL plus the route.
 * @param {string | undefined} publicUrl
 */
export function tickAudience(publicUrl) {
  return publicUrl ? `${publicUrl.replace(/\/+$/, "")}/_platform/tick` : undefined;
}

/**
 * @typedef {object} TickAuthOptions
 * @property {Parameters<typeof jwtVerify>[1]} [keys] the key set; Google's by default
 * @property {string} [audience] the app's tick URL; from `PUBLIC_URL` by default
 * @property {string} [email] the tick's service account; `PLATFORM_TICK_SA` by default
 * @property {() => Date} [now]
 */

/**
 * Verifies the tick's `Authorization: Bearer` ID token: RS256 under Google's keys, Google's issuer,
 * the app's tick URL as audience, the tick service account's verified email, and not expired.
 * @param {string | undefined} authorization
 * @param {TickAuthOptions} [options]
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function verifyTickToken(authorization, options = {}) {
  const audience = options.audience ?? tickAudience(process.env.PUBLIC_URL);
  const email = options.email ?? process.env.PLATFORM_TICK_SA;
  if (!audience || !email) return { ok: false, reason: "PUBLIC_URL or PLATFORM_TICK_SA is not set" };
  const match = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(authorization ?? "");
  if (!match) return { ok: false, reason: "no bearer token" };
  let payload;
  try {
    ({ payload } = await jwtVerify(match[1], options.keys ?? defaultKeys(), {
      algorithms: ["RS256"],
      issuer: GOOGLE_ISSUER,
      audience,
      requiredClaims: ["exp", "iat"],
      currentDate: options.now?.(),
    }));
  } catch (err) {
    return { ok: false, reason: /** @type {{ code?: string }} */ (err).code ?? "invalid token" };
  }
  if (payload.email !== email) return { ok: false, reason: "email is not the tick service account" };
  if (payload.email_verified !== true) return { ok: false, reason: "email is not verified" };
  return { ok: true };
}
