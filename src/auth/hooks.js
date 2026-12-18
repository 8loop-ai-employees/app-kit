import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import express from "express";

import { BODY_LIMIT_BYTES } from "../server/config.js";
import { contextOf } from "./context.js";

/** The header carrying `sha256=<hex>`, the HMAC-SHA256 of the raw body under `HOOK_SECRET`. */
export const HOOK_SIGNATURE_HEADER = "x-hook-signature";

/**
 * Compares two strings in time that depends on neither: both are hashed first, so the lengths the
 * comparison sees are equal.
 *
 * @param {string | Buffer} a
 * @param {string | Buffer} b
 */
function sameSecret(a, b) {
  const digest = (/** @type {string | Buffer} */ value) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Reads a body no earlier parser took, so the HMAC covers it byte for byte. */
const readRaw = express.raw({ type: () => true, limit: BODY_LIMIT_BYTES });

/**
 * Middleware for machine endpoints, which `createApp()` puts in front of everything under
 * `/hooks`: no user session, but `HOOK_SECRET`, either as `Authorization: Bearer <secret>` or as
 * `X-Hook-Signature: sha256=<hex>` over the raw body. 401 otherwise, and always while
 * `HOOK_SECRET` is unset. A signature is refused for a body an earlier parser read without keeping
 * its bytes.
 *
 * @param {{ secret?: string }} [options]
 * @returns {import("express").RequestHandler}
 */
export function hooks({ secret } = {}) {
  return (req, res, next) => {
    readRaw(req, res, (/** @type {unknown} */ error) => {
      if (error) return next(error);
      const ctx = contextOf(req);
      const hookSecret = secret || ctx.config.hookSecret;
      const reason = hookSecret ? refusal(req, hookSecret) : "hook_secret_unset";
      if (reason) {
        ctx.logger.warn({ reason }, "hook.refused");
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      next();
    });
  };
}

/**
 * @param {import("express").Request} req
 * @param {string} hookSecret
 * @returns {string | null}
 */
function refusal(req, hookSecret) {
  const authorization = req.get("authorization");
  // The scheme is case-insensitive (RFC 9110 §11.1).
  if (authorization && /^Bearer /i.test(authorization)) {
    return sameSecret(authorization.slice("Bearer ".length), hookSecret) ? null : "bad_bearer";
  }
  const signature = req.get(HOOK_SIGNATURE_HEADER);
  if (!signature) return "no_credentials";
  const presented = signature.replace(/^sha256=/, "").toLowerCase();
  // @ts-ignore the kit's JSON and form parsers keep the bytes they read
  const raw = req.rawBody ?? (Buffer.isBuffer(req.body) ? req.body : hasBody(req) ? null : Buffer.alloc(0));
  if (!raw) return "raw_body_unavailable";
  const expected = createHmac("sha256", hookSecret).update(raw).digest("hex");
  return sameSecret(presented, expected) ? null : "bad_signature";
}

/** @param {import("express").Request} req */
function hasBody(req) {
  return req.get("transfer-encoding") !== undefined || Number(req.get("content-length") ?? 0) > 0;
}
