import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { SignJWT, decodeProtectedHeader, generateKeyPair, jwtVerify } from "jose";

import { createMemoryJtiStore } from "../../src/auth/jti-store.js";
import { deriveKeys } from "../../src/auth/keys.js";
import { issueSessionToken, requireRole, requireUser } from "../../src/auth/session.js";
import { CLIENT_ID, ISSUER, SESSION_SECRET, TENANT_ID, createIssuer, listen, makeApp } from "../server/helpers.js";

/** @typedef {Awaited<ReturnType<typeof createIssuer>>} Issuer */

describe("/auth/session", () => {
  /** @type {Issuer} */
  let issuer;
  /** @type {ReturnType<typeof makeApp>} */
  let kit;
  /** @type {Awaited<ReturnType<typeof listen>>} */
  let served;
  /** @type {{ jti: string, keepUntil: Date }[]} */
  let claimed;

  before(async () => {
    issuer = await createIssuer();
    const store = createMemoryJtiStore();
    claimed = [];
    kit = makeApp({
      fetch: issuer.fetch,
      jwksCooldownMs: 0,
      jtiStore: {
        claim: (/** @type {string} */ jti, /** @type {Date} */ keepUntil) => {
          claimed.push({ jti, keepUntil });
          return store.claim(jti, keepUntil);
        },
      },
    });
    served = await listen(kit.app);
  });

  after(() => served.close());

  /** @param {unknown} idToken */
  const exchange = (idToken) =>
    fetch(`${served.url}/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id_token: idToken }),
    });

  /**
   * @param {string} token
   * @param {string} error
   */
  const refused = async (token, error) => {
    const response = await exchange(token);
    assert.equal(response.status, 401, error);
    assert.deepEqual(await response.json(), { error });
    assert.equal(response.headers.get("set-cookie"), null);
  };

  it("trades a valid ID token for a 60-minute HS256 session token, and sets no cookie", async () => {
    const response = await exchange(await issuer.sign());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.token_type, "Bearer");
    assert.equal(body.expires_in, 3600);
    assert.deepEqual(body.user, { sub: "7", tid: TENANT_ID, name: "Asha Rao", email: "asha@example.com", roles: ["admin"] });

    assert.equal(decodeProtectedHeader(body.token).alg, "HS256");
    const { payload } = await jwtVerify(body.token, deriveKeys(SESSION_SECRET).session, { algorithms: ["HS256"] });
    assert.equal(/** @type {number} */ (payload.exp) - /** @type {number} */ (payload.iat), 3600);
    assert.equal(payload.sub, "7");
    assert.deepEqual(payload.roles, ["admin"]);
  });

  it("accepts an aud array that contains the client id, and a token expired within the 60 s skew", async () => {
    const now = Math.floor(Date.now() / 1000);
    assert.equal((await exchange(await issuer.sign({ aud: ["other", CLIENT_ID] }))).status, 200);
    assert.equal((await exchange(await issuer.sign({ exp: now - 30, iat: now - 330 }))).status, 200);
  });

  it("keeps a seen jti until exp + 60 s", async () => {
    const now = Math.floor(Date.now() / 1000);
    const jti = "kept-jti";
    assert.equal((await exchange(await issuer.sign({ jti, exp: now + 120 }))).status, 200);
    const entry = claimed.find((item) => item.jti === jti);
    assert.equal(entry?.keepUntil.getTime(), (now + 120 + 60) * 1000);
  });

  describe("refuses", () => {
    it("a token with alg none", async () => {
      const head = Buffer.from(JSON.stringify({ alg: "none", kid: "key-1" })).toString("base64url");
      const [, body] = (await issuer.sign()).split(".");
      await refused(`${head}.${body}.`, "unexpected_algorithm");
    });

    it("an HS256 token, even one keyed with the issuer's public key", async () => {
      const publicN = Buffer.from(String(issuer.keys[0].n), "base64url");
      const token = await new SignJWT({ iss: ISSUER, aud: CLIENT_ID, tid: TENANT_ID, sub: "7", jti: "hs" })
        .setProtectedHeader({ alg: "HS256", kid: "key-1" })
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(publicN);
      await refused(token, "unexpected_algorithm");
    });

    it("a token signed by another key under a known kid", async () => {
      const { privateKey } = await generateKeyPair("RS256");
      await refused(await issuer.sign({}, { key: privateKey }), "invalid_signature");
    });

    it("an unknown kid, after refetching the key set once", async () => {
      assert.equal((await exchange(await issuer.sign())).status, 200);
      const before = issuer.jwksFetches;
      const { privateKey } = await generateKeyPair("RS256");
      await refused(await issuer.sign({}, { key: privateKey, header: { kid: "key-unknown" } }), "unknown_signing_key");
      assert.equal(issuer.jwksFetches, before + 1);
    });

    it("a token with no kid, or an empty one, though its signature is good", async () => {
      await refused(await issuer.sign({}, { header: { kid: undefined } }), "unknown_signing_key");
      await refused(await issuer.sign({}, { header: { kid: "" } }), "unknown_signing_key");
    });

    it("an access token: typ at+jwt", async () => {
      await refused(await issuer.sign({}, { header: { typ: "at+jwt" } }), "access_token");
      await refused(await issuer.sign({}, { header: { typ: "application/at+jwt" } }), "access_token");
    });

    it("an access token: a scope claim", async () => {
      await refused(await issuer.sign({ scope: "openid profile" }), "access_token");
    });

    it("an access token: a client_id claim", async () => {
      await refused(await issuer.sign({ client_id: CLIENT_ID }), "access_token");
    });

    it("a wrong iss, including one the right issuer is a prefix of", async () => {
      await refused(await issuer.sign({ iss: "https://other.8loop.ai" }), "issuer_mismatch");
      await refused(await issuer.sign({ iss: `${ISSUER}.attacker.tld` }), "issuer_mismatch");
    });

    it("an aud without the client id", async () => {
      await refused(await issuer.sign({ aud: "another-portal" }), "audience_mismatch");
      await refused(await issuer.sign({ aud: ["another-portal"] }), "audience_mismatch");
    });

    it("an expired token", async () => {
      const now = Math.floor(Date.now() / 1000);
      await refused(await issuer.sign({ exp: now - 300, iat: now - 600 }), "token_expired");
    });

    it("a token issued in the future", async () => {
      const now = Math.floor(Date.now() / 1000);
      await refused(await issuer.sign({ iat: now + 300, exp: now + 900 }), "token_not_yet_valid");
    });

    it("a wrong tid", async () => {
      await refused(await issuer.sign({ tid: "43" }), "tenant_mismatch");
    });

    it("a token with no jti", async () => {
      await refused(await issuer.sign({ jti: undefined }), "jti_missing");
    });

    it("a replayed jti", async () => {
      const token = await issuer.sign({ jti: "once-only" });
      assert.equal((await exchange(token)).status, 200);
      await refused(token, "jti_replayed");
    });

    it("a token that is not a JWS", async () => {
      await refused("not.a-token", "malformed_token");
    });

    it("a missing id_token with 400", async () => {
      const response = await exchange(undefined);
      assert.equal(response.status, 400);
    });
  });

  it("answers 503 when the issuer's key set cannot be fetched", async () => {
    const down = makeApp({
      fetch: async () => new Response("unavailable", { status: 503 }),
      jtiStore: createMemoryJtiStore(),
    });
    const server = await listen(down.app);
    try {
      const response = await fetch(`${server.url}/auth/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: await issuer.sign() }),
      });
      assert.equal(response.status, 503);
    } finally {
      await server.close();
    }
  });

  it("does not use up the jti of a refused token", async () => {
    await refused(await issuer.sign({ jti: "kept-for-later", tid: "43" }), "tenant_mismatch");
    assert.equal((await exchange(await issuer.sign({ jti: "kept-for-later" }))).status, 200);
  });
});

describe("requireUser and requireRole", () => {
  /** @type {Awaited<ReturnType<typeof listen>>} */
  let served;
  const keys = deriveKeys(SESSION_SECRET);
  const user = (/** @type {string[]} */ roles) => ({ sub: "7", tid: TENANT_ID, name: "Asha", email: "a@example.com", roles });

  before(async () => {
    const kit = makeApp();
    // @ts-ignore the kit adds `user`
    kit.app.get("/api/me", requireUser, (req, res) => res.json(req.user));
    kit.app.get("/api/admin", requireRole("admin"), (req, res) => res.json({ ok: true }));
    kit.app.get("/api/staff", requireRole("admin", "supervisor"), (req, res) => res.json({ ok: true }));
    served = await listen(kit.app);
  });

  after(() => served.close());

  const call = (/** @type {string} */ target, /** @type {string | undefined} */ token) =>
    fetch(`${served.url}${target}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

  it("passes a valid session token and sets req.user", async () => {
    const { token } = await issueSessionToken(user(["agent"]), keys.session);
    const response = await call("/api/me", token);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), user(["agent"]));
  });

  it("answers 401 without a token, with an expired one, with another secret's, or another tenant's", async () => {
    assert.equal((await call("/api/me", undefined)).status, 401);
    const expired = await issueSessionToken(user(["agent"]), keys.session, Date.now() - 2 * 3600 * 1000);
    assert.equal((await call("/api/me", expired.token)).status, 401);
    const foreign = await issueSessionToken(user(["agent"]), deriveKeys("b".repeat(64)).session);
    assert.equal((await call("/api/me", foreign.token)).status, 401);
    const otherTenant = await issueSessionToken({ ...user(["agent"]), tid: "43" }, keys.session);
    const response = await call("/api/me", otherTenant.token);
    assert.equal(response.status, 401);
    assert.match(String(response.headers.get("www-authenticate")), /^Bearer/);
  });

  it("answers 403 to requireRole('admin') for a session whose role is agent", async () => {
    const { token } = await issueSessionToken(user(["agent"]), keys.session);
    const response = await call("/api/admin", token);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "forbidden" });
  });

  it("passes requireRole for a role it names, and answers 401 to requireRole without a session", async () => {
    const admin = await issueSessionToken(user(["admin"]), keys.session);
    assert.equal((await call("/api/admin", admin.token)).status, 200);
    const supervisor = await issueSessionToken(user(["supervisor"]), keys.session);
    assert.equal((await call("/api/staff", supervisor.token)).status, 200);
    assert.equal((await call("/api/admin", undefined)).status, 401);
  });

  it("takes the Bearer scheme in any case", async () => {
    const { token } = await issueSessionToken(user(["admin"]), keys.session);
    for (const scheme of ["bearer", "BEARER"]) {
      const headers = { Authorization: `${scheme} ${token}` };
      assert.equal((await fetch(`${served.url}/api/me`, { headers })).status, 200, scheme);
      assert.equal((await fetch(`${served.url}/api/admin`, { headers })).status, 200, scheme);
    }
  });

  it("needs at least one role name", () => {
    assert.throws(() => requireRole());
  });
});

describe("the in-memory jti store", () => {
  it("refuses a jti whose keep-until has passed, and one already claimed", async () => {
    let now = 1_000_000;
    const store = createMemoryJtiStore({ now: () => now });
    assert.equal(await store.claim("late", new Date(now - 1)), false);
    assert.equal(store.size, 0);
    assert.equal(await store.claim("fresh", new Date(now + 60_000)), true);
    assert.equal(await store.claim("fresh", new Date(now + 60_000)), false);
    now += 60_001;
    assert.equal(await store.claim("fresh", new Date(now - 1)), false, "swept, then too late to claim again");
    assert.equal(await store.claim("other", new Date(now + 60_000)), true);
    assert.equal(store.size, 1);
  });
});
