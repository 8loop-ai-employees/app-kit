import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createPrivateKey } from "node:crypto";
import express from "express";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { mountTick } from "../../src/jobs/index.js";
import { GOOGLE_ISSUER, tickAudience, verifyTickToken } from "../../src/jobs/tick-auth.js";

const PUBLIC_URL = "https://acme.apps.example.com";
const AUDIENCE = `${PUBLIC_URL}/_platform/tick`;
const TICK_SA = "apps-tick@apps-example.iam.gserviceaccount.com";

/** @type {Awaited<ReturnType<typeof generateKeyPair>>} */
let google;
/** @type {Awaited<ReturnType<typeof generateKeyPair>>} */
let stranger;
/** @type {ReturnType<typeof createLocalJWKSet>} */
let keys;
/** @type {import("node:http").Server} */
let server;
let url = "";
let ticks = 0;

before(async () => {
  google = await generateKeyPair("RS256", { extractable: true });
  stranger = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(google.publicKey)), kid: "google-1", alg: "RS256", use: "sig" };
  keys = createLocalJWKSet({ keys: [jwk] });
  const app = express();
  mountTick(app, {
    keys,
    audience: AUDIENCE,
    email: TICK_SA,
    runtime: {
      async runTick() {
        ticks++;
        return { status: 200, counts: { passes: 1 } };
      },
    },
  });
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());
  url = `http://127.0.0.1:${address.port}/_platform/tick`;
});

after(() => new Promise((resolve) => server.close(() => resolve(undefined))));

/**
 * A token as Cloud Scheduler's OIDC token, with overrides.
 * @param {{ claims?: Record<string, unknown>, issuer?: string, audience?: string, alg?: string, key?: any, kid?: string, exp?: number, iat?: number }} [o]
 */
async function token(o = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({ email: TICK_SA, email_verified: true, ...o.claims })
    .setProtectedHeader({ alg: o.alg ?? "RS256", kid: o.kid ?? "google-1", typ: "JWT" })
    .setIssuer(o.issuer ?? GOOGLE_ISSUER)
    .setAudience(o.audience ?? AUDIENCE)
    .setSubject("1234567890")
    .setIssuedAt(o.iat ?? now - 5)
    .setExpirationTime(o.exp ?? now + 3600);
  return jwt.sign(o.key ?? google.privateKey);
}

/** @param {string | undefined} authorization */
async function post(authorization) {
  const before = ticks;
  const res = await fetch(url, { method: "POST", headers: authorization ? { authorization } : {} });
  return { status: res.status, body: await res.json(), ran: ticks > before };
}

describe("POST /_platform/tick", () => {
  test("runs the tick for Google's token for the tick service account", async () => {
    const res = await post(`Bearer ${await token()}`);
    assert.deepEqual(res, { status: 200, body: { passes: 1 }, ran: true });
  });

  /** @type {Array<[string, () => Promise<string | undefined>]>} */
  const refusals = [
    ["no Authorization header", async () => undefined],
    ["a scheme other than Bearer", async () => `Basic ${await token()}`],
    ["a token that is not a JWT", async () => "Bearer not-a-token"],
    ["a token signed by a key Google did not publish", async () => `Bearer ${await token({ key: stranger.privateKey })}`],
    ["a token naming an unknown key id", async () => `Bearer ${await token({ kid: "other" })}`],
    ["an HS256 token", async () => `Bearer ${await token({ alg: "HS256", key: new TextEncoder().encode("x".repeat(32)) })}`],
    ["an RS384 token signed by Google's key", async () => {
      const key = createPrivateKey({ key: /** @type {any} */ (await exportJWK(google.privateKey)), format: "jwk" });
      return `Bearer ${await token({ alg: "RS384", key })}`;
    }],
    ["an unsigned token", async () => {
      const t = await token();
      const [, payload] = t.split(".");
      const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      return `Bearer ${header}.${payload}.`;
    }],
    ["a tampered payload", async () => {
      const [h, , s] = (await token()).split(".");
      const payload = Buffer.from(JSON.stringify({ iss: GOOGLE_ISSUER, aud: AUDIENCE, email: TICK_SA, email_verified: true, exp: 9e9, iat: 1 })).toString("base64url");
      return `Bearer ${h}.${payload}.${s}`;
    }],
    ["another issuer", async () => `Bearer ${await token({ issuer: "https://accounts.example.com" })}`],
    ["Google's other issuer spelling", async () => `Bearer ${await token({ issuer: "accounts.google.com" })}`],
    ["another app's tick URL as audience", async () => `Bearer ${await token({ audience: "https://other.apps.example.com/_platform/tick" })}`],
    ["the app's root URL as audience", async () => `Bearer ${await token({ audience: PUBLIC_URL })}`],
    ["another service account", async () => `Bearer ${await token({ claims: { email: "someone@apps-example.iam.gserviceaccount.com" } })}`],
    ["no email", async () => `Bearer ${await token({ claims: { email: undefined } })}`],
    ["email_verified false", async () => `Bearer ${await token({ claims: { email_verified: false } })}`],
    ["email_verified as the string true", async () => `Bearer ${await token({ claims: { email_verified: "true" } })}`],
    ["no email_verified", async () => `Bearer ${await token({ claims: { email_verified: undefined } })}`],
    ["an expired token", async () => `Bearer ${await token({ iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 })}`],
  ];

  for (const [name, make] of refusals) {
    test(`answers 401 without running the tick for ${name}`, async () => {
      const res = await post(await make());
      assert.deepEqual(res, { status: 401, body: { error: "unauthorized" }, ran: false });
    });
  }
});

describe("verifyTickToken", () => {
  test("refuses every token when PUBLIC_URL or PLATFORM_TICK_SA is unset", async () => {
    const saved = { PUBLIC_URL: process.env.PUBLIC_URL, PLATFORM_TICK_SA: process.env.PLATFORM_TICK_SA };
    try {
      delete process.env.PUBLIC_URL;
      process.env.PLATFORM_TICK_SA = TICK_SA;
      const verdict = await verifyTickToken(`Bearer ${await token()}`, { keys });
      assert.deepEqual(verdict, { ok: false, reason: "PUBLIC_URL or PLATFORM_TICK_SA is not set" });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("reads the audience and the service account from the environment", async () => {
    const saved = { PUBLIC_URL: process.env.PUBLIC_URL, PLATFORM_TICK_SA: process.env.PLATFORM_TICK_SA };
    try {
      process.env.PUBLIC_URL = `${PUBLIC_URL}/`;
      process.env.PLATFORM_TICK_SA = TICK_SA;
      assert.deepEqual(await verifyTickToken(`Bearer ${await token()}`, { keys }), { ok: true });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("checks expiry against the injected clock", async () => {
    const t = await token();
    const options = { keys, audience: AUDIENCE, email: TICK_SA };
    assert.deepEqual(await verifyTickToken(`Bearer ${t}`, { ...options, now: () => new Date() }), { ok: true });
    const later = await verifyTickToken(`Bearer ${t}`, { ...options, now: () => new Date(Date.now() + 2 * 3600_000) });
    assert.equal(later.ok, false);
  });

  test("tickAudience is the public URL plus the route", () => {
    assert.equal(tickAudience("https://a.example.com"), "https://a.example.com/_platform/tick");
    assert.equal(tickAudience("https://a.example.com//"), "https://a.example.com/_platform/tick");
    assert.equal(tickAudience(undefined), undefined);
  });
});

describe("the tick route's answer", () => {
  /**
   * @param {() => Promise<any>} runTick
   */
  async function postTo(runTick) {
    const app = express();
    mountTick(app, { keys, audience: AUDIENCE, email: TICK_SA, runtime: { runTick } });
    const s = await new Promise((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    try {
      const { port } = /** @type {import("node:net").AddressInfo} */ (/** @type {any} */ (s).address());
      const res = await fetch(`http://127.0.0.1:${port}/_platform/tick`, {
        method: "POST",
        headers: { authorization: `Bearer ${await token()}` },
      });
      return { status: res.status, body: await res.json() };
    } finally {
      await new Promise((resolve) => /** @type {any} */ (s).close(() => resolve(undefined)));
    }
  }

  test("is 503 while the instance drains, so the scheduler's next tick finds another", async () => {
    assert.deepEqual(await postTo(async () => ({ status: 503, counts: null })), { status: 503, body: {} });
  });

  test("is 500 when the tick throws", async () => {
    const res = await postTo(async () => {
      throw new Error("database unreachable");
    });
    assert.deepEqual(res, { status: 500, body: { error: "tick failed" } });
  });
});
