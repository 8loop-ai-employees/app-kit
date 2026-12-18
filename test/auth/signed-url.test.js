import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, it } from "node:test";

import { deriveKeys } from "../../src/auth/keys.js";
import { requireSignedUrl, signUrl } from "../../src/auth/signed-url.js";
import { SESSION_SECRET, listen, makeApp } from "../server/helpers.js";

const media = deriveKeys(SESSION_SECRET).media;
/** The guard's clock and the signer's: one fixed instant, so no assertion straddles a second. */
const NOW_MS = 1_800_000_000_250;
const now = () => NOW_MS;
const sign = (/** @type {string} */ path, /** @type {number} */ ttl = 300) => signUrl(path, ttl, { secret: SESSION_SECRET, now });
/** A valid tag over any path and exp, as only the key holder could make it. */
const tag = (/** @type {string} */ path, /** @type {string | number} */ exp) =>
  createHmac("sha256", media).update(`media-url\n${path}\n${exp}`).digest("base64url");
const nowSeconds = () => Math.floor(NOW_MS / 1000);

describe("signUrl", () => {
  it("returns <path>?exp=<exp>&sig=<sig>, the HMAC of media-url LF path LF exp in unpadded base64url", () => {
    const url = signUrl("/media/a.mp3", 120, { secret: SESSION_SECRET, now: () => 1_700_000_000_000 });
    assert.equal(url, `/media/a.mp3?exp=1700000120&sig=${tag("/media/a.mp3", 1700000120)}`);
    assert.doesNotMatch(url, /=$/);
  });

  it("percent-encodes what needs it and keeps what is encoded", () => {
    assert.match(sign("/media/call 1/é.mp3"), /^\/media\/call%201\/%C3%A9\.mp3\?/);
    assert.match(sign("/media/call%201.mp3"), /^\/media\/call%201\.mp3\?/);
  });

  it("throws on a query string or a fragment", () => {
    assert.throws(() => sign("/media/a.mp3?x=1"), /query/);
    assert.throws(() => sign("/media/a.mp3#x"), /query/);
  });

  it("throws on a dot segment, encoded or not", () => {
    for (const path of ["/media/../secret", "/media/./a.mp3", "/media/%2e%2e/secret", "/media/.%2E/x", "/media/.."]) {
      assert.throws(() => sign(path), /dot segment/, path);
    }
    assert.doesNotThrow(() => sign("/media/.well-named..mp3"));
  });

  it("throws on a relative path, a malformed encoding, or a ttl over 10 minutes", () => {
    assert.throws(() => sign("media/a.mp3"), /absolute/);
    assert.throws(() => sign("//evil.example/a"), /absolute/);
    assert.throws(() => sign("/media/%zz"), /percent/);
    assert.throws(() => sign("/media/a.mp3", 601), /ttl/);
    assert.throws(() => sign("/media/a.mp3", 0), /ttl/);
  });
});

describe("requireSignedUrl", () => {
  /** @type {Awaited<ReturnType<typeof listen>>} */
  let served;

  before(async () => {
    const kit = makeApp({ now });
    kit.app.get("/media/{*path}", requireSignedUrl, (req, res) => res.type("audio/mpeg").send(Buffer.from("audio")));
    served = await listen(kit.app);
  });

  after(() => served?.close());

  const status = async (/** @type {string} */ target) => (await fetch(`${served.url}${target}`)).status;

  it("passes a URL signUrl made", async () => {
    assert.equal(await status(sign("/media/call-1.mp3")), 200);
    assert.equal(await status(sign("/media/call 1/é.mp3")), 200);
  });

  it("answers 401 from the second its exp names", async () => {
    for (const exp of [nowSeconds() - 1, nowSeconds()]) {
      assert.equal(await status(`/media/a.mp3?exp=${exp}&sig=${tag("/media/a.mp3", exp)}`), 401, String(exp));
    }
    const next = nowSeconds() + 1;
    assert.equal(await status(`/media/a.mp3?exp=${next}&sig=${tag("/media/a.mp3", next)}`), 200);
  });

  it("answers 401 to a tampered path", async () => {
    const url = sign("/media/a.mp3");
    assert.equal(await status(url.replace("/media/a.mp3", "/media/b.mp3")), 401);
  });

  it("answers 401 to an exp changed after signing", async () => {
    const url = new URL(sign("/media/a.mp3"), "http://x");
    const exp = Number(url.searchParams.get("exp")) + 60;
    assert.equal(await status(`/media/a.mp3?exp=${exp}&sig=${url.searchParams.get("sig")}`), 401);
  });

  it("answers 401 to an exp more than 10 minutes ahead, even with a valid tag", async () => {
    const exp = nowSeconds() + 601;
    assert.equal(await status(`/media/a.mp3?exp=${exp}&sig=${tag("/media/a.mp3", exp)}`), 401);
    const near = nowSeconds() + 600;
    assert.equal(await status(`/media/a.mp3?exp=${near}&sig=${tag("/media/a.mp3", near)}`), 200);
  });

  it("answers 401 to any query parameter besides one exp and one sig", async () => {
    const url = sign("/media/a.mp3");
    const query = url.split("?")[1];
    const [expPair, sigPair] = query.split("&");
    for (const target of [
      `/media/a.mp3?${query}&x=1`,
      `/media/a.mp3?x=1&${query}`,
      `/media/a.mp3?${expPair}&${expPair}&${sigPair}`,
      `/media/a.mp3?${query}&${sigPair}`,
      `/media/a.mp3?${expPair}`,
      `/media/a.mp3?${sigPair}`,
      "/media/a.mp3",
      `/media/a.mp3?${expPair}&${sigPair}&`,
      `/media/a.mp3?${expPair}&sig`,
    ]) {
      assert.equal(await status(target), 401, target);
    }
    assert.equal(await status(`/media/a.mp3?${sigPair}&${expPair}`), 200, "the order of the two does not matter");
  });

  it("answers 401 to an exp with a sign or a leading zero", async () => {
    const exp = nowSeconds() + 60;
    for (const written of [`0${exp}`, `+${exp}`]) {
      assert.equal(await status(`/media/a.mp3?exp=${written}&sig=${tag("/media/a.mp3", written)}`), 401, written);
    }
  });
});

describe("the signUrl createApp returns", () => {
  const appSecret = "m".repeat(64);
  /** @type {string | undefined} */
  let envSecret;
  /** @type {Awaited<ReturnType<typeof listen>>} */
  let served;
  /** @type {ReturnType<typeof makeApp>} */
  let kit;

  before(async () => {
    envSecret = process.env.SESSION_SECRET;
    kit = makeApp({ sessionSecret: appSecret, now });
    kit.app.get("/media/{*path}", requireSignedUrl, (req, res) => res.type("audio/mpeg").send(Buffer.from("audio")));
    served = await listen(kit.app);
  });

  after(async () => {
    if (envSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = envSecret;
    await served?.close();
  });

  it("signs with the app's key, so its URL passes whether SESSION_SECRET is unset or another", async () => {
    for (const value of [undefined, "o".repeat(64)]) {
      if (value === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = value;
      const url = kit.signUrl("/media/a.mp3", 120);
      assert.equal(url, `/media/a.mp3?exp=${nowSeconds() + 120}&sig=${createHmac("sha256", deriveKeys(appSecret).media).update(`media-url\n/media/a.mp3\n${nowSeconds() + 120}`).digest("base64url")}`);
      assert.equal((await fetch(`${served.url}${url}`)).status, 200, String(value));
    }
  });

  it("checks the path and the ttl as signUrl does", () => {
    assert.throws(() => kit.signUrl("/media/a.mp3", 601), /ttl/);
    assert.throws(() => kit.signUrl("/media/../x"), /dot segment/);
  });
});
