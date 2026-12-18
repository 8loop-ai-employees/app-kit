import { createRemoteJWKSet, customFetch, decodeProtectedHeader, errors, jwtVerify } from "jose";

/** The contract's ceiling on clock skew for `exp` and `iat`. */
export const MAX_CLOCK_SKEW_SECONDS = 60;

/** Why an ID token was refused; `code` is what the client is told. */
export class AuthRefusal extends Error {
  /**
   * @param {string} code
   * @param {number} [status]
   */
  constructor(code, status = 401) {
    super(code);
    this.name = "AuthRefusal";
    this.code = code;
    this.status = status;
  }
}

const refuse = (/** @type {string} */ code, status = 401) => {
  throw new AuthRefusal(code, status);
};

const ACCESS_TOKEN_TYPES = new Set(["at+jwt", "application/at+jwt"]);

/**
 * @typedef {object} IdTokenClaims
 * @property {string} sub
 * @property {string} tid
 * @property {string} jti
 * @property {number} exp
 * @property {string} [name]
 * @property {string} [email]
 * @property {string[]} [roles]
 */

/**
 * The server-side check of an 8loop ID token: every rejection in `oidc-contract.md` §4 except
 * `nonce`, which only the browser that made the request can check, plus the two checks that tell
 * an ID token from an access token. It does not consult the seen-`jti` store; the caller does,
 * last, so a refused token never uses up its `jti`.
 *
 * @param {object} options
 * @param {string} options.issuer
 * @param {string} options.clientId
 * @param {string} options.tenantId
 * @param {() => number} [options.now]  milliseconds
 * @param {typeof fetch} [options.fetch]  for the key set; tests pass their own
 * @param {number} [options.cooldownMs]  the least time between two key-set fetches
 * @returns {(token: string) => Promise<IdTokenClaims>}
 */
export function createIdTokenVerifier({ issuer, clientId, tenantId, now = Date.now, fetch: fetchImpl, cooldownMs }) {
  /** @type {Record<string | symbol, unknown>} */
  const jwksOptions = {};
  if (cooldownMs !== undefined) jwksOptions.cooldownDuration = cooldownMs;
  if (fetchImpl) jwksOptions[customFetch] = fetchImpl;
  // jose caches the set and refetches once on an unknown kid, at most once per cooldown.
  const keySet = createRemoteJWKSet(new URL(`${issuer}/oauth/jwks.json`), jwksOptions);

  return async function verifyIdToken(token) {
    if (typeof token !== "string" || token.split(".").length !== 3) refuse("malformed_token");

    let header;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      refuse("malformed_token");
    }
    // Pinned before the key is looked up or anything else is read: the header is the attacker's.
    if (header.alg !== "RS256") refuse("unexpected_algorithm");
    // 8loop names its key in every token; without a kid jose would try any key in the set.
    if (typeof header.kid !== "string" || header.kid === "") refuse("unknown_signing_key");

    const currentDate = new Date(now());
    let payload;
    try {
      ({ payload } = await jwtVerify(token, keySet, {
        algorithms: ["RS256"],
        clockTolerance: MAX_CLOCK_SKEW_SECONDS,
        currentDate,
      }));
    } catch (error) {
      refuse(...refusalFor(error));
    }

    if (typeof header.typ === "string" && ACCESS_TOKEN_TYPES.has(header.typ.toLowerCase())) refuse("access_token");
    // 8loop's access tokens share the ID token's key, issuer and audience; these claims are theirs.
    if ("scope" in payload || "client_id" in payload) refuse("access_token");

    if (payload.iss !== issuer) refuse("issuer_mismatch");
    const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audience.includes(clientId)) refuse("audience_mismatch");

    const nowSeconds = Math.floor(currentDate.getTime() / 1000);
    if (typeof payload.exp !== "number" || payload.exp + MAX_CLOCK_SKEW_SECONDS < nowSeconds) refuse("token_expired");
    if (typeof payload.iat !== "number" || payload.iat - MAX_CLOCK_SKEW_SECONDS > nowSeconds) {
      refuse("token_not_yet_valid");
    }
    if (String(payload.tid) !== String(tenantId)) refuse("tenant_mismatch");
    if (typeof payload.sub !== "string" || !payload.sub) refuse("subject_missing");
    if (typeof payload.jti !== "string" || !payload.jti) refuse("jti_missing");

    return /** @type {IdTokenClaims} */ (/** @type {unknown} */ (payload));
  };
}

/**
 * @param {unknown} error
 * @returns {[string, number?]}
 */
function refusalFor(error) {
  if (error instanceof AuthRefusal) return [error.code, error.status];
  if (error instanceof errors.JWKSNoMatchingKey) return ["unknown_signing_key"];
  if (error instanceof errors.JWSSignatureVerificationFailed) return ["invalid_signature"];
  if (error instanceof errors.JWTExpired) return ["token_expired"];
  if (error instanceof errors.JOSEAlgNotAllowed) return ["unexpected_algorithm"];
  if (error instanceof errors.JWTClaimValidationFailed) {
    return [error.claim === "iat" || error.claim === "nbf" ? "token_not_yet_valid" : "invalid_claims"];
  }
  // The key set could not be fetched or read: 8loop's fault or the network's, not the token's.
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) return ["jwks_unavailable", 503];
  if (error instanceof errors.JOSEError && error.code === "ERR_JOSE_GENERIC") return ["jwks_unavailable", 503];
  if (error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid) return ["malformed_token"];
  if (error instanceof errors.JOSEError) return ["invalid_token"];
  return ["jwks_unavailable", 503];
}
