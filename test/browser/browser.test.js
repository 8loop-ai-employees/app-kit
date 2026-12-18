import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, describe, it } from "node:test";

import { AuthError, KIT_VERSION, SDK_COMMIT, SDK_SHA256, SIGN_IN_SCOPE, createKit } from "../../src/browser/index.js";
import { APP_ORIGIN, ISSUER, installBrowser } from "./fakes.js";

const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @type {Awaited<ReturnType<typeof installBrowser>> | null} */
let browser = null;
afterEach(() => {
  browser?.restore();
  browser = null;
});

describe("the vendored portals-kit SDK", () => {
  it("is 8loop's docs/portals-kit/8loop-app-sdk.js at the pinned commit, unchanged", async () => {
    assert.match(SDK_COMMIT, /^[0-9a-f]{40}$/);
    const source = await readFile(new URL("../../src/browser/8loop-app-sdk.js", import.meta.url));
    assert.equal(createHash("sha256").update(source).digest("hex"), SDK_SHA256);
    assert.equal(KIT_VERSION, "1.0.0");
  });
});

describe("signIn", () => {
  it("asks 8loop for openid profile email roles, and trades the ID token for a session", async () => {
    browser = await installBrowser({ embedded: true });
    const kit = createKit();
    const session = await kit.signIn();

    assert.equal(SIGN_IN_SCOPE, "openid profile email roles");
    assert.equal(browser.state.authRequests.length, 1);
    assert.equal(browser.state.authRequests[0].message.scope, "openid profile email roles");
    assert.equal(browser.state.authRequests[0].targetOrigin, ISSUER);
    assert.equal(session.token, "session-1");
    assert.deepEqual(kit.user, { sub: "7", tid: "42", roles: ["agent"] });
    assert.equal(JSON.parse(String(browser.sessionStorage.getItem("8loop:app-session"))).token, "session-1");
  });

  it("asks for the same scope on the top-level redirect, and keeps the page to return to", async () => {
    browser = await installBrowser({ embedded: false, path: "/reports/7?tab=calls" });
    const kit = createKit();
    const pending = kit.signIn();
    const deadline = Date.now() + 5_000;
    let failure = null;
    pending.catch((error) => (failure = error));
    while (browser.state.assigned.length === 0) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline, "signIn() never sent the page to 8loop");
      await wait(2);
    }
    const authorize = new URL(browser.state.assigned[0]);
    assert.equal(`${authorize.origin}${authorize.pathname}`, `${ISSUER}/oauth/authorize`);
    assert.equal(authorize.searchParams.get("scope"), "openid profile email roles");
    assert.equal(authorize.searchParams.get("redirect_uri"), `${APP_ORIGIN}/callback`);
    assert.equal(browser.sessionStorage.getItem("8loop:return-to"), "/reports/7?tab=calls");
  });

  it("completes the redirect on /callback and returns to the page it left", async () => {
    browser = await installBrowser({ embedded: false, path: `/callback?code=c1&state=S1&iss=${encodeURIComponent(ISSUER)}` });
    browser.sessionStorage.setItem("8loop:redirect-state", JSON.stringify({ state: "S1", nonce: "N1", verifier: "V1" }));
    browser.sessionStorage.setItem("8loop:return-to", "/reports/7?tab=calls");
    browser.state.nonce = "N1";
    const kit = createKit();
    const session = await kit.signIn();
    assert.equal(session.token, "session-1");
    assert.deepEqual(browser.state.replaced.at(-1), [null, "", `${APP_ORIGIN}/reports/7?tab=calls`]);
    assert.equal(browser.sessionStorage.getItem("8loop:return-to"), null);
  });

  it("returns to a saved path starting // as a path on the app's own origin", async () => {
    browser = await installBrowser({ embedded: false, path: `/callback?code=c1&state=S1&iss=${encodeURIComponent(ISSUER)}` });
    browser.sessionStorage.setItem("8loop:redirect-state", JSON.stringify({ state: "S1", nonce: "N1", verifier: "V1" }));
    browser.sessionStorage.setItem("8loop:return-to", "//evil.example/x");
    browser.state.nonce = "N1";
    await createKit().signIn();
    const [, , returned] = browser.state.replaced.at(-1) ?? [];
    assert.equal(returned, `${APP_ORIGIN}//evil.example/x`);
    assert.equal(new URL(returned).origin, APP_ORIGIN);
  });

  it("keeps no session from a sign-in that signOut() overtook", async () => {
    browser = await installBrowser({ embedded: true });
    const kit = createKit();
    const pending = kit.signIn();
    kit.signOut();
    await assert.rejects(pending, (error) => error instanceof AuthError && error.code === "signed_out");
    assert.equal(kit.user, null);
    assert.equal(browser.sessionStorage.getItem("8loop:app-session"), null);
    assert.equal((await kit.signIn()).token, "session-2");
  });

  it("rejects a callback with an empty code with an AuthError", async () => {
    browser = await installBrowser({ embedded: false, path: `/callback?code=&state=S1&iss=${encodeURIComponent(ISSUER)}` });
    const kit = createKit();
    await assert.rejects(kit.signIn(), (error) => error instanceof AuthError && error.code === "invalid_callback");
    assert.equal(browser.state.sessionPosts, 0);
  });

  it("keeps the session in memory when sessionStorage refuses it", async () => {
    browser = await installBrowser({ embedded: true });
    browser.sessionStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const kit = createKit();
    const session = await kit.signIn();
    assert.equal(session.token, "session-1");
    assert.deepEqual(kit.user, { sub: "7", tid: "42", roles: ["agent"] });
    assert.equal((await kit.apiFetch("/api/reports")).status, 200);
    assert.deepEqual(browser.state.apiAuthorizations, ["Bearer session-1"]);
  });

  it("shares one sign-in between concurrent callers", async () => {
    browser = await installBrowser({ embedded: true });
    const kit = createKit();
    await Promise.all([kit.apiFetch("/api/a"), kit.apiFetch("/api/b"), kit.signIn()]);
    assert.equal(browser.state.sessionPosts, 1);
    assert.equal(browser.state.authRequests.length, 1);
  });

  it("shows a Sign in button that opens the app in a new tab when the embedded handshake times out", async () => {
    browser = await installBrowser({ embedded: true, parentAnswers: false, path: "/reports/7" });
    const kit = createKit({ handshakeTimeoutMs: 20 });
    await assert.rejects(kit.signIn(), (error) => error instanceof AuthError && error.code === "handshake_timeout");

    const prompts = browser.document.body.children.filter((child) => child.hasAttribute("data-8loop-sign-in"));
    assert.equal(prompts.length, 1);
    const button = prompts[0].find((element) => element.tagName === "BUTTON");
    assert.ok(button);
    assert.equal(button.textContent, "Sign in");
    assert.deepEqual(browser.state.opened, []);
    button.click();
    assert.deepEqual(browser.state.opened, [[`${APP_ORIGIN}/reports/7`, "_blank", "noopener"]]);
    assert.deepEqual(browser.state.assigned, [], "the frame itself is never sent to 8loop's sign-in page");

    await assert.rejects(kit.signIn());
    assert.equal(browser.document.body.children.length, 1, "a second timeout shows no second button");
  });
});

describe("apiFetch", () => {
  it("re-runs signIn() once on a 401 and retries", async () => {
    browser = await installBrowser({ embedded: true, api: (authorization) => (authorization === "Bearer session-1" ? 200 : 401) });
    browser.sessionStorage.setItem(
      "8loop:app-session",
      JSON.stringify({ token: "stale", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { sub: "7", tid: "42", roles: [] } }),
    );
    const kit = createKit();
    const response = await kit.apiFetch("/api/reports", { headers: { Accept: "application/json" } });

    assert.equal(response.status, 200);
    assert.deepEqual(browser.state.apiAuthorizations, ["Bearer stale", "Bearer session-1"]);
    assert.equal(browser.state.sessionPosts, 1);
    assert.equal(browser.state.authRequests.length, 1);
  });

  it("returns the second 401 rather than signing in again", async () => {
    browser = await installBrowser({ embedded: true, api: () => 401 });
    const kit = createKit();
    const response = await kit.apiFetch("/api/reports");
    assert.equal(response.status, 401);
    assert.equal(browser.state.apiAuthorizations.length, 2);
    assert.equal(browser.state.sessionPosts, 2, "one sign-in before the first call, one after its 401");
    assert.equal(browser.state.authRequests.length, 2);
  });

  it("signs in before the first call when there is no session, and renews one about to expire", async () => {
    browser = await installBrowser({ embedded: true });
    browser.sessionStorage.setItem(
      "8loop:app-session",
      JSON.stringify({ token: "nearly-expired", expiresAt: Math.floor(Date.now() / 1000) + 10, user: { sub: "7", tid: "42", roles: [] } }),
    );
    const kit = createKit();
    const response = await kit.apiFetch("/api/reports");
    assert.equal(response.status, 200);
    assert.deepEqual(browser.state.apiAuthorizations, ["Bearer session-1"]);
  });

  it("keeps the caller's headers and adds the bearer", async () => {
    browser = await installBrowser({ embedded: true });
    const kit = createKit();
    await kit.signIn();
    /** @type {Headers | undefined} */
    let sent;
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      sent = new Headers(init?.headers);
      return real(input, init);
    };
    await kit.apiFetch("/api/reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(sent?.get("content-type"), "application/json");
    assert.equal(sent?.get("authorization"), "Bearer session-1");
  });

  it("refuses a URL on another origin before sending anything", async () => {
    browser = await installBrowser({ embedded: true });
    const kit = createKit();
    for (const target of ["https://evil.example/collect", "//evil.example/collect", new URL("https://acme.8loop.ai/api/v1/x"), new Request("https://evil.example/collect")]) {
      await assert.rejects(kit.apiFetch(target), (error) => error instanceof AuthError && error.code === "cross_origin", String(target));
    }
    assert.deepEqual(browser.state.apiAuthorizations, []);
    assert.equal(browser.state.sessionPosts, 0);
    assert.equal((await kit.apiFetch(`${APP_ORIGIN}/api/reports`)).status, 200);
  });

  it("retries a Request with its body after a 401", async () => {
    browser = await installBrowser({ embedded: true, api: (authorization) => (authorization === "Bearer session-1" ? 200 : 401) });
    browser.sessionStorage.setItem(
      "8loop:app-session",
      JSON.stringify({ token: "stale", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { sub: "7", tid: "42", roles: [] } }),
    );
    const kit = createKit();
    const body = JSON.stringify({ text: "a note" });
    const request = new Request(`${APP_ORIGIN}/api/notes`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    const response = await kit.apiFetch(request);
    assert.equal(response.status, 200);
    assert.deepEqual(browser.state.apiAuthorizations, ["Bearer stale", "Bearer session-1"]);
    assert.deepEqual(browser.state.apiBodies, [body, body]);
  });

  it("retries a streamed body after a 401", async () => {
    browser = await installBrowser({ embedded: true, api: (authorization) => (authorization === "Bearer session-1" ? 200 : 401) });
    browser.sessionStorage.setItem(
      "8loop:app-session",
      JSON.stringify({ token: "stale", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { sub: "7", tid: "42", roles: [] } }),
    );
    const kit = createKit();
    const text = "a streamed upload";
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    const response = await kit.apiFetch("/api/upload", { method: "POST", body, duplex: "half" });
    assert.equal(response.status, 200);
    assert.deepEqual(browser.state.apiBodies, [text, text]);
  });

  it("sends to the URL it checked, not one resolved again against the document's base", async () => {
    browser = await installBrowser({ embedded: true });
    const kit = createKit();
    await kit.signIn();
    /** @type {string[]} */
    const sentTo = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      sentTo.push(input instanceof Request ? input.url : String(input));
      return real(input, init);
    };
    await kit.apiFetch("api/reports?x=1");
    assert.deepEqual(sentTo, [`${APP_ORIGIN}/api/reports?x=1`]);
  });

  it("retries with a session another call already renewed, rather than signing in again", async () => {
    browser = await installBrowser({ embedded: true, api: (authorization) => (authorization === "Bearer stale" ? 401 : 200) });
    browser.sessionStorage.setItem(
      "8loop:app-session",
      JSON.stringify({ token: "stale", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { sub: "7", tid: "42", roles: [] } }),
    );
    const kit = createKit();
    const real = globalThis.fetch;
    /** @type {() => void} */
    let releaseLate = () => {};
    const held = new Promise((resolve) => (releaseLate = () => resolve(undefined)));
    let staleSends = 0;
    globalThis.fetch = async (input, init) => {
      // The second call's 401 is held until the first call has signed in again.
      if (new Headers(init?.headers).get("authorization") === "Bearer stale" && ++staleSends === 2) await held;
      return real(input, init);
    };
    const first = kit.apiFetch("/api/a");
    const late = kit.apiFetch("/api/b");
    assert.equal((await first).status, 200);
    releaseLate();
    assert.equal((await late).status, 200);
    assert.equal(browser.state.sessionPosts, 1);
    assert.deepEqual(browser.state.apiAuthorizations, ["Bearer stale", "Bearer session-1", "Bearer stale", "Bearer session-1"]);
  });
});
