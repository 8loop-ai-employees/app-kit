import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { hooks } from "../../src/auth/hooks.js";
import { HOOK_SECRET, listen, makeApp } from "../server/helpers.js";

const hmac = (/** @type {string} */ secret, /** @type {string} */ body) => createHmac("sha256", secret).update(body).digest("hex");

describe("/hooks/*", () => {
  /** @type {ReturnType<typeof makeApp>} */
  let kit;
  /** @type {Awaited<ReturnType<typeof listen>>} */
  let served;

  before(async () => {
    kit = makeApp();
    kit.app.post("/hooks/x", (req, res) => res.json({ body: Buffer.isBuffer(req.body) ? req.body.toString() : req.body }));
    served = await listen(kit.app);
  });

  after(() => served.close());

  /** @param {Record<string, string>} headers @param {string} [body] */
  const post = (headers, body = JSON.stringify({ event: "done" })) =>
    fetch(`${served.url}/hooks/x`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });

  it("answers 401 without HOOK_SECRET", async () => {
    const response = await post({});
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  });

  it("answers 401 to a bad HMAC", async () => {
    const body = JSON.stringify({ event: "done" });
    assert.equal((await post({ "X-Hook-Signature": `sha256=${hmac("wrong-secret", body)}` }, body)).status, 401);
    assert.equal((await post({ "X-Hook-Signature": `sha256=${hmac(HOOK_SECRET, "another body")}` }, body)).status, 401);
    assert.equal((await post({ "X-Hook-Signature": "sha256=" }, body)).status, 401);
  });

  it("answers 401 to a wrong bearer", async () => {
    assert.equal((await post({ Authorization: "Bearer not-the-secret" })).status, 401);
    assert.equal((await post({ Authorization: `Bearer ${HOOK_SECRET}x` })).status, 401);
  });

  it("passes the secret as a bearer, the scheme in any case", async () => {
    const response = await post({ Authorization: `Bearer ${HOOK_SECRET}` });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { body: { event: "done" } });
    for (const scheme of ["bearer", "BEARER"]) {
      assert.equal((await post({ Authorization: `${scheme} ${HOOK_SECRET}` })).status, 200, scheme);
    }
  });

  it("passes an HMAC-SHA256 of the raw body, with or without the sha256= prefix", async () => {
    const body = JSON.stringify({ event: "done", n: 1 });
    const signed = await post({ "X-Hook-Signature": `sha256=${hmac(HOOK_SECRET, body)}` }, body);
    assert.equal(signed.status, 200);
    assert.deepEqual(await signed.json(), { body: { event: "done", n: 1 } });
    assert.equal((await post({ "X-Hook-Signature": hmac(HOOK_SECRET, body).toUpperCase() }, body)).status, 200);
  });

  it("signs a body no parser read, byte for byte", async () => {
    const body = "plain text, not JSON";
    const response = await fetch(`${served.url}/hooks/x`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Hook-Signature": `sha256=${hmac(HOOK_SECRET, body)}` },
      body,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { body });
  });

  it("logs the refusal without the secret", async () => {
    const before = kit.lines.length;
    assert.equal((await post({ Authorization: `Bearer ${HOOK_SECRET}x` })).status, 401);
    const refusals = kit.lines.slice(before).filter((line) => line.msg === "hook.refused");
    assert.deepEqual(refusals.map((line) => line.reason), ["bad_bearer"]);
    assert.ok(!JSON.stringify(refusals).includes(HOOK_SECRET));
  });
});

describe("hooks() with HOOK_SECRET unset", () => {
  it("answers 401 to every request", async () => {
    const kit = makeApp({ hookSecret: "" });
    kit.app.post("/hooks/x", (req, res) => res.json({ ok: true }));
    const served = await listen(kit.app);
    try {
      const body = "{}";
      for (const headers of [{}, { Authorization: "Bearer " }, { "X-Hook-Signature": `sha256=${hmac("", body)}` }]) {
        const response = await fetch(`${served.url}/hooks/x`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
        assert.equal(response.status, 401);
      }
    } finally {
      await served.close();
    }
  });

  it("refuses a signature when an earlier parser read the body without keeping its bytes", async () => {
    const kit = makeApp({ hookSecret: "" });
    const routeSecret = "r".repeat(32);
    const dropRaw = (/** @type {any} */ req, /** @type {any} */ res, /** @type {() => void} */ next) => {
      delete req.rawBody;
      next();
    };
    kit.app.post("/inbound", dropRaw, hooks({ secret: routeSecret }), (req, res) => res.json({ ok: true }));
    const served = await listen(kit.app);
    try {
      const body = JSON.stringify({ event: "done" });
      const signed = (/** @type {string} */ signedBody) => ({ "Content-Type": "application/json", "X-Hook-Signature": `sha256=${hmac(routeSecret, signedBody)}` });
      assert.equal((await fetch(`${served.url}/inbound`, { method: "POST", headers: signed(body), body })).status, 401);
      assert.equal((await fetch(`${served.url}/inbound`, { method: "POST", headers: signed(""), body })).status, 401, "not an empty body's signature either");
      const reasons = kit.lines.filter((line) => line.msg === "hook.refused").map((line) => line.reason);
      assert.deepEqual(reasons, ["raw_body_unavailable", "raw_body_unavailable"]);
      assert.equal((await fetch(`${served.url}/inbound`, { method: "POST", headers: signed("") })).status, 200, "a request with no body signs the empty string");
    } finally {
      await served.close();
    }
  });

  it("can be given its secret, for a route outside /hooks", async () => {
    const kit = makeApp({ hookSecret: "" });
    const routeSecret = "r".repeat(32);
    kit.app.post("/inbound", hooks({ secret: routeSecret }), (req, res) => res.json({ ok: true }));
    const served = await listen(kit.app);
    try {
      const response = await fetch(`${served.url}/inbound`, { method: "POST", headers: { Authorization: `Bearer ${routeSecret}` } });
      assert.equal(response.status, 200);
    } finally {
      await served.close();
    }
  });
});
