import { hkdfSync } from "node:crypto";

/** HKDF `info` labels. A key derived under one never verifies a tag made under the other. */
export const SESSION_KEY_LABEL = "8loop-app-kit session v1";
export const MEDIA_KEY_LABEL = "8loop-app-kit media-url v1";

const KEY_BYTES = 32;

/** The shortest `SESSION_SECRET` the kit accepts: the platform writes 64 hex characters. */
export const MIN_SECRET_LENGTH = 32;

/**
 * @param {string} secret
 * @param {string} label
 * @returns {Uint8Array}
 */
function derive(secret, label) {
  return new Uint8Array(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), label, KEY_BYTES));
}

/** @type {Map<string, { session: Uint8Array, media: Uint8Array }>} */
const cache = new Map();

/**
 * The session key and the media-URL key, each derived from `SESSION_SECRET` by HKDF-SHA256
 * (RFC 5869) under its own label. Neither is the secret itself.
 *
 * @param {string} secret
 * @returns {{ session: Uint8Array, media: Uint8Array }}
 */
export function deriveKeys(secret) {
  if (!secret) throw new Error("app-kit: SESSION_SECRET is not set");
  // Checked here as well as in the config: the route guards read the secret from the environment.
  if (String(secret).length < MIN_SECRET_LENGTH) {
    throw new Error(`app-kit: SESSION_SECRET is shorter than ${MIN_SECRET_LENGTH} characters`);
  }
  let keys = cache.get(secret);
  if (!keys) {
    keys = { session: derive(secret, SESSION_KEY_LABEL), media: derive(secret, MEDIA_KEY_LABEL) };
    cache.set(secret, keys);
  }
  return keys;
}
