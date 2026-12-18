/**
 * 8loop portal SDK — the app side of the sign-in handshake.
 *
 * Zero dependencies, zero build step: a browser ES module you can copy into your
 * app and import directly. Everything it does is standard OpenID Connect
 * (authorization code + PKCE); the only 8loop-specific part is the postMessage
 * handshake that lets an app embedded in the 8loop shell obtain a code without a
 * top-level redirect.
 *
 * It is deliberately one file you can read end to end. `oidc-contract.md` is the
 * normative document: it says what an app MUST validate and why. This file is
 * that contract, implemented once so you do not have to.
 *
 * Usage, embedded or standalone:
 *
 *     import { createAuthClient } from "./8loop-app-sdk.js";
 *
 *     const auth = createAuthClient({
 *       issuer: "https://acme.8loop.ai",
 *       clientId: "…",                       // from Settings → Portals
 *       redirectUri: "https://app.example.com/callback",
 *       tenantId: "42",                      // optional, but validate it if you know it
 *     });
 *
 *     const session = await auth.signIn();   // embedded: silent; standalone: redirects
 *     session.claims.email;
 */

export const KIT_VERSION = "1.0.0";

/** Message types on the parent channel. Both are 8loop-specific. */
export const AUTH_REQUEST_TYPE = "8loop:auth-request";
export const AUTH_CODE_TYPE = "8loop:auth-code";

/** RS256 is the only algorithm 8loop signs with, and the only one accepted. */
const ALLOWED_ALG = "RS256";

/** Clock skew allowed on `exp`/`iat`. The contract's ceiling is 60 s. */
const MAX_CLOCK_SKEW_SECONDS = 60;

/** How long to wait for the parent to answer before falling back. */
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;

const DEFAULT_SCOPE = "openid profile email";

/** Session bounds from the contract. Both are ceilings, not suggestions. */
export const MAX_SESSION_ABSOLUTE_MS = 8 * 60 * 60 * 1_000;
export const MAX_SESSION_IDLE_MS = 60 * 60 * 1_000;

const STATE_STORAGE_KEY = "8loop:redirect-state";

export class AuthError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.cause = cause;
  }
}

const fail = (code, message, cause) => {
  throw new AuthError(code, message, cause);
};

// ---------------------------------------------------------------- primitives

const textEncoder = new TextEncoder();

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function base64UrlDecode(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

const randomUrlSafe = (byteLength) =>
  base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteLength)));

/**
 * A PKCE pair. The verifier never leaves this tab: only its SHA-256 digest is
 * sent with the authorization request, and the verifier itself is presented at
 * the token endpoint. That is what makes a stolen code useless.
 */
async function createPkcePair() {
  const verifier = randomUrlSafe(32);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(verifier),
  );
  return { verifier, challenge: base64UrlEncode(new Uint8Array(digest)) };
}

/**
 * The origin of the page that framed us, for diagnostics only.
 *
 * Never the default `parentOrigin`: whoever frames the app controls this value,
 * so trusting it would let any site that frames the app receive its challenge
 * and answer with a code minted for a different 8loop user (login CSRF).
 */
export function referrerOrigin() {
  try {
    return document.referrer ? new URL(document.referrer).origin : null;
  } catch {
    return null;
  }
}

function originOf(url) {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

/** True when this document is framed by another. */
export const isEmbedded = () => window.parent !== window;

// ------------------------------------------------------------ token exchange

/**
 * Exchange a code for tokens.
 *
 * Form-encoded and header-free on purpose. `application/x-www-form-urlencoded`
 * is a CORS-safelisted content type, so this stays a *simple* request and no
 * preflight is sent. Add any custom header — or `credentials: "include"` — and
 * the browser preflights it; 8loop's global CORS layer answers the OPTIONS with
 * an opaque 400 and your exchange fails with a network error that names nothing.
 * If your exchange fails that way, this is why.
 */
async function exchangeCode({
  tokenEndpoint,
  code,
  verifier,
  clientId,
  redirectUri,
  clientSecret,
}) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: verifier,
  });
  // Confidential clients only, and only where the secret is not shipped to a
  // browser — a server-rendered app proxying this call. A SPA is a public client.
  if (clientSecret) body.set("client_secret", clientSecret);

  let response;
  try {
    response = await fetch(tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  } catch (cause) {
    fail("network_error", "The token endpoint could not be reached", cause);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    fail(
      payload.error ?? "token_request_failed",
      payload.error_description ?? `Token exchange failed (${response.status})`,
    );
  }
  return payload;
}

// -------------------------------------------------------------- verification

/**
 * JWKS with a one-shot refetch on an unknown `kid`.
 *
 * 8loop rotates signing keys in two phases — the new key is published before it
 * signs anything — so a cached document is normally enough. The refetch covers
 * the case where it is not, and is bounded to once per unknown kid so a garbage
 * kid cannot be used to hammer the endpoint.
 */
function createJwksCache(jwksUri) {
  let keys = null;
  let inFlight = null;

  const load = async () => {
    if (!inFlight) {
      inFlight = fetch(jwksUri, { method: "GET" })
        .then((response) => {
          if (!response.ok)
            fail("jwks_unavailable", `JWKS fetch failed (${response.status})`);
          return response.json();
        })
        .then((document) => {
          keys = Array.isArray(document.keys) ? document.keys : [];
          return keys;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };

  return async (kid) => {
    const find = (set) =>
      set.find((key) => key.kid === kid && key.kty === "RSA");
    const found = keys ? find(keys) : null;
    if (found) return found;
    const refreshed = await load();
    const key = find(refreshed);
    if (!key) fail("unknown_signing_key", `No JWKS key matches kid ${kid}`);
    return key;
  };
}

async function verifySignature(idToken, jwk) {
  const [header, payload, signature] = idToken.split(".");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: ALLOWED_ALG, ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlDecode(signature),
    textEncoder.encode(`${header}.${payload}`),
  );
  if (!valid)
    fail("invalid_signature", "The ID token signature did not verify");
}

/**
 * Validate an ID token. Every check here is required by the contract; none of
 * them is optional, and an app that skips one accepts a token minted for someone
 * else.
 */
export async function verifyIdToken(
  idToken,
  { issuer, clientId, nonce, tenantId, findKey },
) {
  const parts = String(idToken).split(".");
  if (parts.length !== 3) fail("malformed_token", "The ID token is not a JWS");

  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
  } catch (cause) {
    fail("malformed_token", "The ID token could not be decoded", cause);
  }

  // Pin the algorithm BEFORE looking at anything else. Reading `alg` from the
  // token and trusting it is the `alg: none` / HS256-with-the-public-key family
  // of attacks; the only safe use of the header is `kid`.
  if (header.alg !== ALLOWED_ALG) {
    fail("unexpected_algorithm", `Expected ${ALLOWED_ALG}, got ${header.alg}`);
  }
  await verifySignature(idToken, await findKey(header.kid));

  if (claims.iss !== issuer)
    fail("issuer_mismatch", "iss is not the configured issuer");
  // `aud` may be a string or an array; the app's own client_id must be in it.
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(clientId)) {
    fail("audience_mismatch", "aud is not this app's client_id");
  }
  if (nonce !== undefined && nonce !== null && claims.nonce !== nonce) {
    fail("nonce_mismatch", "nonce does not match the value this app generated");
  }
  if (
    tenantId !== undefined &&
    tenantId !== null &&
    String(claims.tid) !== String(tenantId)
  ) {
    fail("tenant_mismatch", "tid is not the expected tenant");
  }

  const now = Math.floor(Date.now() / 1_000);
  if (
    typeof claims.exp !== "number" ||
    claims.exp + MAX_CLOCK_SKEW_SECONDS < now
  ) {
    fail("token_expired", "exp is in the past");
  }
  if (
    typeof claims.iat === "number" &&
    claims.iat - MAX_CLOCK_SKEW_SECONDS > now
  ) {
    fail("token_not_yet_valid", "iat is in the future");
  }
  return claims;
}

// ------------------------------------------------------------------- session

/**
 * An in-memory session with the contract's bounds enforced.
 *
 * Memory, not a cookie: a cookie set in-frame is a third-party cookie, blocked
 * by default in every current browser, and it would also make the app CSRF-able
 * from inside the 8loop shell. Use `sessionStorage` only if you need the session
 * to survive a reload of your own frame; never `localStorage`, which outlives
 * the tab and is shared across every frame on your origin.
 */
export function createSession(tokens, claims, { now = Date.now } = {}) {
  const startedAt = now();
  let lastSeenAt = startedAt;
  return {
    ...tokens,
    claims,
    startedAt,
    touch() {
      lastSeenAt = now();
    },
    get expired() {
      const at = now();
      return (
        at - startedAt >= MAX_SESSION_ABSOLUTE_MS ||
        at - lastSeenAt >= MAX_SESSION_IDLE_MS
      );
    },
  };
}

// -------------------------------------------------------------------- client

export function createAuthClient(options) {
  const {
    issuer,
    clientId,
    redirectUri,
    tenantId = null,
    clientSecret = null,
    scope = DEFAULT_SCOPE,
    // The 8loop page that frames the app is served from the issuer's origin.
    // Pass it explicitly only if your users reach 8loop on another domain.
    parentOrigin = originOf(issuer),
    timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  } = options ?? {};

  if (!issuer) fail("configuration_error", "issuer is required");
  if (!clientId) fail("configuration_error", "clientId is required");

  const base = issuer.replace(/\/+$/, "");
  const endpoints = {
    authorization: `${base}/oauth/authorize`,
    token: `${base}/oauth/token`,
    userinfo: `${base}/oauth/userinfo`,
    jwks: `${base}/oauth/jwks.json`,
  };
  const findKey = createJwksCache(endpoints.jwks);

  const finish = async ({ code, verifier, nonce, usedRedirectUri }) => {
    const tokens = await exchangeCode({
      tokenEndpoint: endpoints.token,
      code,
      verifier,
      clientId,
      redirectUri: usedRedirectUri,
      clientSecret,
    });
    const claims = await verifyIdToken(tokens.id_token, {
      issuer: base,
      clientId,
      nonce,
      tenantId,
      findKey,
    });
    return createSession(tokens, claims);
  };

  /**
   * Ask the 8loop page that framed us for a code.
   *
   * Rejects rather than hanging if the parent does not answer: 8loop stays
   * silent on failure by design (a rate limit, a revoked portal, a network
   * fault), so the timeout is the app's only signal to fall back to its own
   * login.
   */
  const authorizeEmbedded = async ({ scope: scopeOverride } = {}) => {
    if (!isEmbedded()) fail("not_embedded", "This document is not in a frame");
    if (!parentOrigin) {
      fail(
        "configuration_error",
        "parentOrigin could not be determined — pass it explicitly",
      );
    }

    const { verifier, challenge } = await createPkcePair();
    const nonce = randomUrlSafe(16);
    const state = randomUrlSafe(16);
    const reqId = randomUrlSafe(8);

    const answer = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(
          new AuthError("handshake_timeout", "8loop did not answer in time"),
        );
      }, timeoutMs);

      function onMessage(event) {
        // The mirror image of the parent's own checks. Both are required: the
        // origin says who sent it, the source says which window.
        if (event.origin !== parentOrigin) return;
        if (event.source !== window.parent) return;
        const data = event.data;
        if (!data || typeof data !== "object") return;
        if (data.type !== AUTH_CODE_TYPE || data.req_id !== reqId) return;
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        resolve(data);
      }

      window.addEventListener("message", onMessage);
      window.parent.postMessage(
        {
          type: AUTH_REQUEST_TYPE,
          req_id: reqId,
          code_challenge: challenge,
          code_challenge_method: "S256",
          scope: scopeOverride ?? scope,
          state,
          nonce,
        },
        parentOrigin,
      );
    });

    if (answer.state !== state) {
      fail("state_mismatch", "The answer did not echo this request's state");
    }
    // The contract's identity check. A code minted for another app's client_id
    // would fail the exchange anyway, but failing here says why.
    if (answer.client_id !== clientId) {
      fail("client_mismatch", "8loop answered for a different client_id");
    }
    if (answer.issuer !== base) {
      fail("issuer_mismatch", "8loop answered with a different issuer");
    }
    // The parent names the registered URI the code is pinned to. Accept it only
    // if it is ours: a parent that named someone else's URI would be redirecting
    // our exchange somewhere we do not control.
    const answeredUri = String(answer.redirect_uri ?? "");
    if (
      redirectUri
        ? answeredUri !== redirectUri
        : originOf(answeredUri) !== window.location.origin
    ) {
      fail(
        "redirect_uri_mismatch",
        "8loop answered with an unexpected redirect_uri",
      );
    }

    return finish({
      code: answer.code,
      verifier,
      nonce,
      usedRedirectUri: answeredUri,
    });
  };

  /**
   * Top-level redirect login, for the same app opened outside the 8loop shell.
   * Never call this from inside the frame: 8loop sets `X-Frame-Options: DENY`,
   * so its login page cannot render there.
   */
  const startRedirectLogin = async ({ scope: scopeOverride } = {}) => {
    if (!redirectUri)
      fail(
        "configuration_error",
        "redirectUri is required for the redirect flow",
      );
    const { verifier, challenge } = await createPkcePair();
    const nonce = randomUrlSafe(16);
    const state = randomUrlSafe(16);
    sessionStorage.setItem(
      STATE_STORAGE_KEY,
      JSON.stringify({ state, nonce, verifier }),
    );
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: scopeOverride ?? scope,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    window.location.assign(`${endpoints.authorization}?${query}`);
    // Navigation is asynchronous; never let the caller continue as if signed in.
    return new Promise(() => {});
  };

  /**
   * Complete a redirect login. Call it unconditionally on your callback route.
   *
   * The code is stripped from the URL before the exchange resolves: an
   * authorization code in `location.href` is in the back/forward history, in the
   * document title bar, and in anything that reports the current URL.
   */
  const handleRedirectCallback = async (href = window.location.href) => {
    const url = new URL(href);
    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");
    const returnedIssuer = url.searchParams.get("iss");
    const error = url.searchParams.get("error");

    const stripUrl = () => {
      for (const key of [
        "code",
        "state",
        "error",
        "error_description",
        "iss",
      ]) {
        url.searchParams.delete(key);
      }
      history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    };

    // RFC 9207: 8loop names itself on every authorization response, so a
    // response with no issuer, or a different one, came from somewhere this
    // client did not send the user; nothing in it, not even an error, is acted on.
    if ((code || error) && returnedIssuer === null) {
      stripUrl();
      fail("issuer_missing", "The authorization response names no issuer");
    }
    if (
      returnedIssuer !== null &&
      returnedIssuer.replace(/\/+$/, "") !== base
    ) {
      stripUrl();
      fail(
        "issuer_mismatch",
        "The authorization response names another issuer",
      );
    }
    if (error) {
      // Read the description BEFORE stripUrl(), which deletes it from the
      // same searchParams object.
      const description =
        url.searchParams.get("error_description") ?? "Authorization failed";
      stripUrl();
      fail(error, description);
    }
    if (!code) return null;

    let saved;
    try {
      saved = JSON.parse(sessionStorage.getItem(STATE_STORAGE_KEY) ?? "null");
    } catch {
      saved = null;
    }
    sessionStorage.removeItem(STATE_STORAGE_KEY);
    stripUrl();

    if (!saved)
      fail("state_missing", "No pending authorization request in this tab");
    if (saved.state !== returnedState)
      fail("state_mismatch", "state did not match");

    return finish({
      code,
      verifier: saved.verifier,
      nonce: saved.nonce,
      usedRedirectUri: redirectUri,
    });
  };

  /** Embedded → silent handshake; standalone → top-level redirect. */
  const signIn = async (args) =>
    isEmbedded() ? authorizeEmbedded(args) : startRedirectLogin(args);

  /**
   * The user's profile from the access token.
   *
   * **Call this from your backend, not from the browser.** The `Authorization`
   * header makes it a preflighted request, and 8loop answers the `OPTIONS` from
   * its global CORS layer, which does not know your origin — so a browser call
   * from a public client fails as an opaque network error. Everything a browser
   * needs is already in the ID token you just validated; this endpoint exists for
   * a server-side caller that holds the access token.
   *
   * Note there is no refresh grant and no logout endpoint: when a session
   * expires, call `signIn()` again. Inside the frame that is silent, so
   * re-establishing costs the user nothing.
   */
  const fetchUserInfo = async (accessToken) => {
    let response;
    try {
      response = await fetch(endpoints.userinfo, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch (cause) {
      // A blocked preflight surfaces as a bare TypeError with no detail, which
      // reads as "8loop is down". Name the actual cause instead.
      fail(
        "userinfo_unreachable",
        "userinfo could not be reached — from a browser this is the refused " +
          "CORS preflight; call it from your backend and read browser-side " +
          "claims from the ID token",
        cause,
      );
    }
    if (!response.ok)
      fail("userinfo_failed", `userinfo returned ${response.status}`);
    return response.json();
  };

  return {
    KIT_VERSION,
    endpoints,
    signIn,
    authorizeEmbedded,
    startRedirectLogin,
    handleRedirectCallback,
    fetchUserInfo,
  };
}
