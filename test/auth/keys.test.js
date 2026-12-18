import assert from "node:assert/strict";
import { createHmac, hkdfSync } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { MEDIA_KEY_LABEL, MIN_SECRET_LENGTH, SESSION_KEY_LABEL, deriveKeys } from "../../src/auth/keys.js";
import { issueSessionToken, requireUser } from "../../src/auth/session.js";
import { requireSignedUrl, signUrl } from "../../src/auth/signed-url.js";
import { SESSION_SECRET, TENANT_ID, listen, makeApp } from "../server/helpers.js";

describe("the keys derived from SESSION_SECRET", () => {
  const keys = deriveKeys(SESSION_SECRET);

  it("are HKDF-SHA256 under their own labels, differ, and neither is the secret", () => {
    assert.equal(SESSION_KEY_LABEL, "8loop-app-kit session v1");
    assert.equal(MEDIA_KEY_LABEL, "8loop-app-kit media-url v1");
    const expected = (/** @type {string} */ label) =>
      Buffer.from(hkdfSync("sha256", Buffer.from(SESSION_SECRET), Buffer.alloc(0), label, 32));
    assert.deepEqual(Buffer.from(keys.session), expected(SESSION_KEY_LABEL));
    assert.deepEqual(Buffer.from(keys.media), expected(MEDIA_KEY_LABEL));
    assert.notDeepEqual(Buffer.from(keys.session), Buffer.from(keys.media));
    assert.notDeepEqual(Buffer.from(keys.session), Buffer.from(SESSION_SECRET));
    assert.equal(keys.session.length, 32);
  });

  it("are refused for a secret shorter than the minimum, wherever it is read from", () => {
    assert.equal(MIN_SECRET_LENGTH, 32);
    assert.throws(() => deriveKeys("s".repeat(MIN_SECRET_LENGTH - 1)), /shorter than 32 characters/);
    assert.throws(() => deriveKeys(""), /not set/);
    assert.equal(deriveKeys("s".repeat(MIN_SECRET_LENGTH)).session.length, 32);
  });

  describe("refuse a tag made for the other purpose", () => {
    /** @type {Awaited<ReturnType<typeof listen>>} */
    let served;

    before(async () => {
      const kit = makeApp();
      kit.app.get("/api/me", requireUser, (req, res) => res.json({ ok: true }));
      kit.app.get("/media/{*path}", requireSignedUrl, (req, res) => res.json({ ok: true }));
      served = await listen(kit.app);
    });

    after(() => served.close());

    it("a media-key signature presented as a session token's signature", async () => {
      const { token } = await issueSessionToken({ sub: "7", tid: TENANT_ID, roles: ["admin"] }, keys.session);
      assert.equal((await fetch(`${served.url}/api/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);

      const [head, body] = token.split(".");
      const mediaSig = createHmac("sha256", keys.media).update(`${head}.${body}`).digest("base64url");
      const forged = `${head}.${body}.${mediaSig}`;
      assert.equal((await fetch(`${served.url}/api/me`, { headers: { Authorization: `Bearer ${forged}` } })).status, 401);
    });

    it("a session-key signature presented as a media sig over the same bytes", async () => {
      const signed = signUrl("/media/call-1.mp3", 300, { secret: SESSION_SECRET });
      assert.equal((await fetch(`${served.url}${signed}`)).status, 200);

      const exp = new URL(signed, "http://x").searchParams.get("exp");
      const sessionSig = createHmac("sha256", keys.session).update(`media-url\n/media/call-1.mp3\n${exp}`).digest("base64url");
      assert.equal((await fetch(`${served.url}/media/call-1.mp3?exp=${exp}&sig=${sessionSig}`)).status, 401);
    });
  });
});
