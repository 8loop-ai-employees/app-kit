import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { EightloopError, createEightloopClient, eightloop } from "../../src/eightloop/index.js";

const KEY = "8l_live_test_key_for_unit_tests";
const ISSUER = "https://acme.8loop.ai";

function fakeFetch(respond = () => new Response(JSON.stringify({ data: { ok: true } }), { status: 200 })) {
  /** @type {Array<{ url: URL, init: RequestInit }>} */
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: new URL(url), init });
    return respond(url, init);
  };
  return { fetch, calls };
}

describe("eightloop client", () => {
  test("sends the tenant API key as a bearer, to the issuer's host under /api/v1", async () => {
    const { fetch, calls } = fakeFetch();
    const client = createEightloopClient({ apiKey: KEY, issuer: `${ISSUER}/`, fetch });
    assert.deepEqual(await client.get("/agents/", { query: { limit: 10, q: undefined } }), { data: { ok: true } });

    assert.equal(calls.length, 1);
    const { url, init } = calls[0];
    assert.equal(url.href, "https://acme.8loop.ai/api/v1/agents/?limit=10");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(headers.get("cookie"), null);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
  });

  test("a path already under /api/ is taken as written", async () => {
    const { fetch, calls } = fakeFetch();
    await createEightloopClient({ apiKey: KEY, issuer: ISSUER, fetch }).get("/api/v1/calls/");
    assert.equal(calls[0].url.href, "https://acme.8loop.ai/api/v1/calls/");
  });

  test("sends a JSON body", async () => {
    const { fetch, calls } = fakeFetch();
    await createEightloopClient({ apiKey: KEY, issuer: ISSUER, fetch }).post("/contacts/", { phone: "+910000000000" });
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.body, JSON.stringify({ phone: "+910000000000" }));
    assert.equal(new Headers(calls[0].init.headers).get("content-type"), "application/json");
  });

  test("never forwards a user's Authorization, even from a request's headers", async () => {
    const { fetch, calls } = fakeFetch();
    const client = createEightloopClient({ apiKey: KEY, issuer: ISSUER, fetch });
    const userRequestHeaders = { authorization: "Bearer users-session-token", "x-request-id": "r1" };

    await assert.rejects(client.get("/agents/", { headers: userRequestHeaders }), /does not take the authorization header/);
    await assert.rejects(client.get("/agents/", { headers: { Authorization: "Bearer user-id-token" } }), /authorization/);
    await assert.rejects(client.get("/agents/", { headers: [["Cookie", "refresh_token=x"]] }), /cookie/);
    await assert.rejects(client.get("/agents/", { headers: new Headers({ "Proxy-Authorization": "Basic x" }) }), /proxy-authorization/);
    assert.equal(calls.length, 0);

    await client.get("/agents/", { headers: { "x-request-id": "r1" } });
    const sent = new Headers(calls[0].init.headers);
    assert.equal(sent.get("authorization"), `Bearer ${KEY}`);
    assert.equal(sent.get("x-request-id"), "r1");
  });

  test("never sends the key to another host", async () => {
    const { fetch, calls } = fakeFetch();
    const client = createEightloopClient({ apiKey: KEY, issuer: ISSUER, fetch });
    for (const path of ["https://evil.example/api/v1/agents/", "//evil.example/x", "agents/", "/\\evil.example/x", "\\\\evil.example"]) {
      await assert.rejects(client.get(path), /path on the tenant's host/, path);
    }
    assert.equal(calls.length, 0);
  });

  test("sends the key over plain http only to a loopback host", async () => {
    const { fetch, calls } = fakeFetch();
    for (const issuer of ["http://acme.8loop.ai", "http://10.0.0.5:8000", "http://127.0.0.1.example.com", "ftp://acme.8loop.ai"]) {
      await assert.rejects(createEightloopClient({ apiKey: KEY, issuer, fetch }).get("/agents/"), /only over https/, issuer);
    }
    assert.equal(calls.length, 0);
    for (const issuer of ["http://localhost:8000", "http://aaa.localhost:8000", "http://127.0.0.1:8000", "http://[::1]:8000"]) {
      await createEightloopClient({ apiKey: KEY, issuer, fetch }).get("/agents/");
    }
    assert.equal(calls.length, 4);
  });

  test("a 2xx answer that is not JSON throws, rather than reading as empty", async () => {
    const { fetch } = fakeFetch(() => new Response("<html>gateway</html>", { status: 200 }));
    await assert.rejects(createEightloopClient({ apiKey: KEY, issuer: ISSUER, fetch }).get("/agents/"), /not JSON/);
  });

  test("a non-2xx answer throws with 8loop's error code", async () => {
    const { fetch } = fakeFetch(
      () => new Response(JSON.stringify({ status: "error", errors: [{ message: "nope", code: "insufficient_permissions" }] }), { status: 403 }),
    );
    const err = await createEightloopClient({ apiKey: KEY, issuer: ISSUER, fetch })
      .delete("/agents/1")
      .catch((e) => e);
    assert.ok(err instanceof EightloopError);
    assert.equal(err.status, 403);
    assert.equal(err.code, "insufficient_permissions");
    assert.doesNotMatch(err.message, new RegExp(KEY));
  });

  test("an empty 204 answers undefined", async () => {
    const { fetch } = fakeFetch(() => new Response(null, { status: 204 }));
    assert.equal(await createEightloopClient({ apiKey: KEY, issuer: ISSUER, fetch }).delete("/agents/1"), undefined);
  });

  describe("the default client", () => {
    const saved = { ...process.env };
    const realFetch = globalThis.fetch;
    beforeEach(() => {
      process.env.EIGHTLOOP_API_KEY = KEY;
      process.env.OIDC_ISSUER = ISSUER;
      delete process.env.APP_ENV;
      delete process.env.EIGHTLOOP_API_ORIGIN;
    });
    afterEach(() => {
      globalThis.fetch = realFetch;
      for (const k of ["EIGHTLOOP_API_KEY", "OIDC_ISSUER", "APP_ENV", "EIGHTLOOP_API_ORIGIN"]) {
        if (k in saved) process.env[k] = saved[k];
        else delete process.env[k];
      }
    });

    test("reads EIGHTLOOP_API_KEY and OIDC_ISSUER at the call", async () => {
      const { fetch, calls } = fakeFetch();
      globalThis.fetch = fetch;
      await eightloop.get("/agents/");
      assert.equal(calls[0].url.origin, ISSUER);
      assert.equal(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${KEY}`);
    });

    test("under APP_ENV=development calls EIGHTLOOP_API_ORIGIN, never the local signer in OIDC_ISSUER", async () => {
      process.env.APP_ENV = "development";
      process.env.OIDC_ISSUER = "http://127.0.0.1:4999";
      const { fetch, calls } = fakeFetch();
      globalThis.fetch = fetch;
      await assert.rejects(eightloop.get("/agents/"), /EIGHTLOOP_API_ORIGIN is not set/);
      assert.equal(calls.length, 0);
      process.env.EIGHTLOOP_API_ORIGIN = ISSUER;
      await eightloop.get("/agents/");
      assert.equal(calls[0].url.origin, ISSUER);
    });

    test("outside development ignores EIGHTLOOP_API_ORIGIN", async () => {
      delete process.env.APP_ENV;
      process.env.EIGHTLOOP_API_ORIGIN = "https://elsewhere.example";
      const { fetch, calls } = fakeFetch();
      globalThis.fetch = fetch;
      await eightloop.get("/agents/");
      assert.equal(calls[0].url.origin, ISSUER);
    });

    test("refuses to call without the key", async () => {
      delete process.env.EIGHTLOOP_API_KEY;
      const { fetch, calls } = fakeFetch();
      globalThis.fetch = fetch;
      await assert.rejects(eightloop.get("/agents/"), /EIGHTLOOP_API_KEY is not set/);
      assert.equal(calls.length, 0);
    });
  });
});
