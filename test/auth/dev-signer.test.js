import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import net from "node:net";
import { describe, it } from "node:test";

import { startDevSigner } from "../../src/auth/dev-signer.js";
import { createMemoryJtiStore } from "../../src/auth/jti-store.js";
import { listen, makeApp } from "../server/helpers.js";

const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

/**
 * An authorization request as the SDK makes it.
 * @param {string} issuer
 * @param {Record<string, string>} [overrides]
 */
const authorizeUrl = (issuer, overrides = {}) => {
  const url = new URL(`${issuer}/oauth/authorize`);
  const params = {
    client_id: "local-app",
    redirect_uri: "http://x/callback",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    ...overrides,
  };
  for (const [name, value] of Object.entries(params)) if (value !== "") url.searchParams.set(name, value);
  return url;
};

/**
 * @param {string} issuer
 * @param {Record<string, string>} form
 */
const redeem = (issuer, form) =>
  fetch(`${issuer}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });

describe("the local OIDC signer", () => {
  it("is refused outside APP_ENV=development", async () => {
    for (const env of [{}, { APP_ENV: "production" }, { APP_ENV: "staging" }, { APP_ENV: "Development" }]) {
      await assert.rejects(startDevSigner({ env }), /APP_ENV=development/, JSON.stringify(env));
    }
  });

  it("signs a user in through the redirect and the code exchange, and the server accepts its token", async (t) => {
    const signer = await startDevSigner({ env: { APP_ENV: "development" }, clientId: "local-app", tenantId: "1" });
    t.after(() => signer.close());
    const kit = makeApp({
      issuer: signer.issuer,
      clientId: signer.clientId,
      tenantId: signer.tenantId,
      appEnv: "development",
      fetch: undefined,
      jtiStore: createMemoryJtiStore(),
    });
    const served = await listen(kit.app);
    t.after(() => served.close());
    const discovery = await (await fetch(`${signer.issuer}/.well-known/openid-configuration`)).json();
    assert.equal(discovery.issuer, signer.issuer);

    const redirectUri = `${served.url}/callback`;
    const authorize = new URL(discovery.authorization_endpoint);
    for (const [name, value] of Object.entries({
      response_type: "code",
      client_id: "local-app",
      redirect_uri: redirectUri,
      scope: "openid profile email roles",
      state: "s1",
      nonce: "n1",
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    })) {
      authorize.searchParams.set(name, value);
    }
    const redirect = await fetch(authorize, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    const back = new URL(String(redirect.headers.get("location")));
    assert.equal(`${back.origin}${back.pathname}`, redirectUri);
    assert.equal(back.searchParams.get("state"), "s1");
    assert.equal(back.searchParams.get("iss"), signer.issuer);

    const exchange = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: String(back.searchParams.get("code")),
        redirect_uri: redirectUri,
        client_id: "local-app",
        code_verifier: VERIFIER,
      }),
    });
    assert.equal(exchange.headers.get("access-control-allow-origin"), "*");
    const tokens = await exchange.json();
    const claims = JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString());
    assert.equal(claims.nonce, "n1");

    const session = await fetch(`${served.url}/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id_token: tokens.id_token }),
    });
    assert.equal(session.status, 200);
    assert.deepEqual((await session.json()).user.roles, ["admin"]);

    const reused = await fetch(discovery.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: String(back.searchParams.get("code")), redirect_uri: redirectUri, client_id: "local-app", code_verifier: VERIFIER }),
    });
    assert.equal(reused.status, 400, "a code is single-use");
  });

  it("refuses an authorization request for another client", async () => {
    const signer = await startDevSigner({ env: { APP_ENV: "development" } });
    try {
      const response = await fetch(authorizeUrl(signer.issuer, { client_id: "other" }), { redirect: "manual" });
      assert.equal(response.status, 400);
    } finally {
      await signer.close();
    }
  });

  it("answers 400 to a request target that is not a URL, and keeps serving", async (t) => {
    const signer = await startDevSigner({ env: { APP_ENV: "development" } });
    t.after(() => signer.close());
    const { port } = new URL(signer.issuer);
    const status = await new Promise((resolve, reject) => {
      const socket = net.connect(Number(port), "127.0.0.1", () => socket.write("GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
      let reply = "";
      socket.on("data", (chunk) => (reply += chunk));
      socket.on("end", () => resolve(reply.split(" ")[1]));
      socket.on("error", reject);
    });
    assert.equal(status, "400");
    assert.equal((await fetch(`${signer.issuer}/oauth/jwks.json`)).status, 200);
  });

  it("drops codes no browser redeemed once they expire", async (t) => {
    const signer = await startDevSigner({ env: { APP_ENV: "development" } });
    t.after(() => signer.close());
    const authorize = () => fetch(authorizeUrl(signer.issuer), { redirect: "manual" });
    await authorize();
    await authorize();
    assert.equal(signer.pendingCodes, 2);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
    await authorize();
    t.mock.timers.reset();
    assert.equal(signer.pendingCodes, 1);
  });

  it("requires PKCE: an S256 challenge to authorize, and its verifier to redeem the code", async (t) => {
    const signer = await startDevSigner({ env: { APP_ENV: "development" } });
    t.after(() => signer.close());
    for (const overrides of [{ code_challenge: "" }, { code_challenge_method: "plain" }, { code_challenge_method: "" }]) {
      const refused = await fetch(authorizeUrl(signer.issuer, overrides), { redirect: "manual" });
      assert.equal(refused.status, 400, JSON.stringify(overrides));
    }
    const codeFrom = async () => {
      const redirect = await fetch(authorizeUrl(signer.issuer), { redirect: "manual" });
      return String(new URL(String(redirect.headers.get("location"))).searchParams.get("code"));
    };
    const form = { client_id: "local-app", redirect_uri: "http://x/callback" };
    for (const verifier of [undefined, "w".repeat(43)]) {
      const code = await codeFrom();
      const wrong = await redeem(signer.issuer, { ...form, code, ...(verifier && { code_verifier: verifier }) });
      assert.equal(wrong.status, 400, String(verifier));
    }
    const right = await redeem(signer.issuer, { ...form, code: await codeFrom(), code_verifier: VERIFIER });
    assert.equal(right.status, 200);
  });
});
