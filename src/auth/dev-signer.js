import { createHash, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";

/**
 * @typedef {object} DevUser
 * @property {string} sub
 * @property {string} name
 * @property {string} email
 * @property {string[]} roles
 */

/** @type {DevUser} */
const DEFAULT_USER = { sub: "1", name: "Local Developer", email: "developer@example.com", roles: ["admin"] };

const CODE_TTL_MS = 60_000;
const ID_TOKEN_TTL_SECONDS = 300;

/**
 * The local OIDC signer `app-kit dev` starts: an issuer on localhost that signs every
 * authorization request in as one local user, with no password, through the same top-level
 * redirect and code exchange as 8loop. It refuses to start unless `APP_ENV=development`, and the
 * server refuses its plain-http issuer outside development too.
 *
 * @param {object} [options]
 * @param {number} [options.port]  0 picks a free port
 * @param {string} [options.host]
 * @param {string} [options.clientId]
 * @param {string} [options.tenantId]
 * @param {Partial<DevUser>} [options.user]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {Promise<{ issuer: string, clientId: string, tenantId: string, close: () => Promise<void>,
 *   signIdToken: (claims?: Record<string, unknown>) => Promise<string>, readonly pendingCodes: number }>}
 */
export async function startDevSigner({
  port = 0,
  host = "127.0.0.1",
  clientId = "local-app",
  tenantId = "1",
  user = {},
  env = process.env,
} = {}) {
  if (env.APP_ENV !== "development") {
    throw new Error("app-kit: the local OIDC signer runs only with APP_ENV=development");
  }
  const devUser = { ...DEFAULT_USER, ...user };
  const kid = `dev-${randomBytes(4).toString("hex")}`;
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" }] };

  /** @type {Map<string, { nonce?: string, redirectUri: string, challenge: string, expires: number }>} */
  const codes = new Map();
  let issuer = "";

  /** @param {Record<string, unknown>} [claims] */
  const signIdToken = async (claims = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      tid: tenantId,
      name: devUser.name,
      email: devUser.email,
      roles: devUser.roles,
      jti: randomUUID().replaceAll("-", ""),
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer(issuer)
      .setAudience(clientId)
      .setSubject(devUser.sub)
      .setIssuedAt(now)
      .setExpirationTime(now + ID_TOKEN_TTL_SECONDS)
      .sign(privateKey);
  };

  const server = http.createServer(async (req, res) => {
    // The SPA reads the key set and exchanges the code from its own origin, as simple requests.
    res.setHeader("Access-Control-Allow-Origin", "*");
    const json = (/** @type {number} */ status, /** @type {unknown} */ body) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    let url;
    try {
      url = new URL(req.url ?? "/", issuer);
    } catch {
      json(400, { error: "invalid_request" });
      return;
    }
    try {
      if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        json(200, {
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          jwks_uri: `${issuer}/oauth/jwks.json`,
          grant_types_supported: ["authorization_code"],
          id_token_signing_alg_values_supported: ["RS256"],
          scopes_supported: ["openid", "profile", "email", "roles"],
          authorization_response_iss_parameter_supported: true,
        });
      } else if (req.method === "GET" && url.pathname === "/oauth/jwks.json") {
        json(200, jwks);
      } else if (req.method === "GET" && url.pathname === "/oauth/authorize") {
        const redirectUri = url.searchParams.get("redirect_uri");
        const challenge = url.searchParams.get("code_challenge");
        // PKCE as 8loop requires it, so a client that skips it fails here and not first in production.
        if (
          url.searchParams.get("client_id") !== clientId ||
          !redirectUri ||
          !challenge ||
          url.searchParams.get("code_challenge_method") !== "S256"
        ) {
          json(400, { error: "invalid_request" });
          return;
        }
        const code = randomBytes(16).toString("base64url");
        const at = Date.now();
        for (const [old, pending] of codes) if (pending.expires < at) codes.delete(old);
        codes.set(code, {
          nonce: url.searchParams.get("nonce") ?? undefined,
          redirectUri,
          challenge,
          expires: at + CODE_TTL_MS,
        });
        const back = new URL(redirectUri);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        back.searchParams.set("iss", issuer);
        res.writeHead(302, { Location: back.toString() });
        res.end();
      } else if (req.method === "POST" && url.pathname === "/oauth/token") {
        const form = new URLSearchParams(await readBody(req));
        const code = form.get("code") ?? "";
        const pending = codes.get(code);
        codes.delete(code);
        if (
          !pending ||
          pending.expires < Date.now() ||
          form.get("client_id") !== clientId ||
          form.get("redirect_uri") !== pending.redirectUri ||
          createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== pending.challenge
        ) {
          json(400, { error: "invalid_grant" });
          return;
        }
        const idToken = await signIdToken(pending.nonce ? { nonce: pending.nonce } : {});
        json(200, {
          access_token: randomBytes(24).toString("base64url"),
          token_type: "Bearer",
          expires_in: ID_TOKEN_TTL_SECONDS,
          id_token: idToken,
          scope: "openid profile email roles",
        });
      } else {
        json(404, { error: "not_found" });
      }
    } catch {
      json(500, { error: "server_error" });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(undefined));
  });
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());
  issuer = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${address.port}`;

  return {
    issuer,
    clientId,
    tenantId,
    signIdToken,
    get pendingCodes() {
      return codes.size;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @returns {Promise<string>}
 */
async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 64 * 1024) throw new Error("body too large");
  }
  return body;
}
