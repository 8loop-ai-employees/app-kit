import express from "express";
import { SignJWT, jwtVerify } from "jose";

import { contextOf } from "./context.js";
import { AuthRefusal, MAX_CLOCK_SKEW_SECONDS } from "./id-token.js";

/** An app session token lives 60 minutes: the contract's idle bound. */
export const SESSION_TTL_SECONDS = 60 * 60;

/** The scope the browser side asks for; the portal must allow `roles`. */
export const SIGN_IN_SCOPE = "openid profile email roles";

/**
 * @typedef {object} SessionUser
 * @property {string} sub
 * @property {string} tid
 * @property {string} [name]
 * @property {string} [email]
 * @property {string[]} roles
 */

/**
 * @param {unknown} roles
 * @returns {string[]}
 */
function rolesOf(roles) {
  if (Array.isArray(roles)) return roles.filter((role) => typeof role === "string");
  return typeof roles === "string" && roles ? [roles] : [];
}

/**
 * An HS256 app session token, signed with the session key derived from `SESSION_SECRET`.
 *
 * @param {SessionUser} user
 * @param {Uint8Array} key
 * @param {number} [nowMs]
 * @returns {Promise<{ token: string, expiresAt: number }>}
 */
export async function issueSessionToken(user, key, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000);
  const expiresAt = iat + SESSION_TTL_SECONDS;
  /** @type {Record<string, unknown>} */
  const claims = { tid: user.tid, roles: user.roles };
  if (user.name !== undefined) claims.name = user.name;
  if (user.email !== undefined) claims.email = user.email;
  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(user.sub)
    .setIssuedAt(iat)
    .setExpirationTime(expiresAt)
    .sign(key);
  return { token, expiresAt };
}

/**
 * @param {string} token
 * @param {Uint8Array} key
 * @param {{ tenantId: string, nowMs?: number }} options
 * @returns {Promise<SessionUser>}
 */
export async function verifySessionToken(token, key, { tenantId, nowMs = Date.now() }) {
  let payload;
  try {
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      currentDate: new Date(nowMs),
      requiredClaims: ["sub", "exp", "iat"],
    }));
  } catch {
    throw new AuthRefusal("invalid_session");
  }
  if (String(payload.tid) !== String(tenantId)) throw new AuthRefusal("invalid_session");
  return {
    sub: String(payload.sub),
    tid: String(payload.tid),
    name: typeof payload.name === "string" ? payload.name : undefined,
    email: typeof payload.email === "string" ? payload.email : undefined,
    roles: rolesOf(payload.roles),
  };
}

/**
 * @param {import("express").Response} res
 * @param {number} status
 * @param {string} error
 */
function refuseResponse(res, status, error) {
  if (status === 401) res.set("WWW-Authenticate", `Bearer error="invalid_token"`);
  res.status(status).json({ error });
}

/**
 * `POST /auth/session` exchanges a verified ID token for an app session token, and
 * `GET /auth/config` tells the browser side which issuer and client to sign in with.
 *
 * @returns {import("express").Router}
 */
export function sessionRouter() {
  const router = express.Router();

  router.get("/auth/config", (req, res) => {
    const { config } = contextOf(req);
    const origin = config.publicUrl ?? `${req.protocol}://${req.get("host")}`;
    res.set("Cache-Control", "no-store").json({
      issuer: config.issuer,
      clientId: config.clientId,
      tenantId: config.tenantId,
      redirectUri: `${origin}/callback`,
      scope: SIGN_IN_SCOPE,
    });
  });

  router.post("/auth/session", async (req, res, next) => {
    const ctx = contextOf(req);
    const idToken = req.body?.id_token;
    res.set("Cache-Control", "no-store");
    if (typeof idToken !== "string" || !idToken) {
      res.status(400).json({ error: "id_token_required" });
      return;
    }
    try {
      const claims = await ctx.verifyIdToken(idToken);
      const keepUntil = new Date((claims.exp + MAX_CLOCK_SKEW_SECONDS) * 1000);
      if (!(await ctx.jtiStore.claim(claims.jti, keepUntil))) throw new AuthRefusal("jti_replayed");

      const user = {
        sub: String(claims.sub),
        tid: String(claims.tid),
        name: claims.name,
        email: claims.email,
        roles: rolesOf(claims.roles),
      };
      const { token, expiresAt } = await issueSessionToken(user, ctx.keys.session, ctx.now());
      ctx.logger.info({ sub: user.sub }, "auth.session");
      res.json({ token, token_type: "Bearer", expires_in: SESSION_TTL_SECONDS, expires_at: expiresAt, user });
    } catch (error) {
      if (error instanceof AuthRefusal) {
        ctx.logger.warn({ reason: error.code }, "auth.session.refused");
        refuseResponse(res, error.status, error.code);
        return;
      }
      next(error);
    }
  });

  return router;
}

/**
 * @param {import("express").Request} req
 * @returns {Promise<SessionUser>}
 */
async function authenticate(req) {
  const ctx = contextOf(req);
  const header = req.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_\-.]+)$/i.exec(header);
  if (!match) throw new AuthRefusal("session_required");
  return verifySessionToken(match[1], ctx.keys.session, { tenantId: ctx.config.tenantId, nowMs: ctx.now() });
}

/**
 * Middleware: the request carries a valid app session token as `Authorization: Bearer`, and
 * `req.user` holds its user. 401 otherwise.
 *
 * @type {import("express").RequestHandler}
 */
export async function requireUser(req, res, next) {
  let user;
  try {
    user = await authenticate(req);
  } catch (error) {
    if (error instanceof AuthRefusal) {
      refuseResponse(res, 401, error.code);
      return;
    }
    next(error);
    return;
  }
  // Outside the try, so an error thrown by the next handler is not taken for a refused token.
  // @ts-ignore the kit adds `user` to the request
  req.user = user;
  next();
}

/**
 * Middleware: a signed-in user holding one of `names` in the `roles` claim, which carries 8loop
 * role names. 401 without a session, 403 without the role.
 *
 * @param {...string} names
 * @returns {import("express").RequestHandler}
 */
export function requireRole(...names) {
  if (names.length === 0) throw new Error("requireRole needs at least one role name");
  // It verifies the token itself rather than trusting a `req.user` some other middleware may set.
  return (req, res, next) => {
    return requireUser(req, res, (/** @type {unknown} */ error) => {
      if (error) return next(error);
      // @ts-ignore the kit adds `user` to the request
      if (req.user.roles.some((role) => names.includes(role))) return next();
      res.status(403).json({ error: "forbidden" });
    });
  };
}
