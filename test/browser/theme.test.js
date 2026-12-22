import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { THEME_REQUEST_TYPE, THEME_TYPE, followTheme } from "../../src/browser/index.js";

const ISSUER = "https://acme.8loop.ai";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** @type {(() => void)[]} */
const restores = [];
afterEach(() => {
  while (restores.length) restores.pop()?.();
});

/**
 * A window, embedded in a fake 8loop parent or at the top level, whose browser prefers `prefers`.
 * @param {{ embedded?: boolean, prefers?: "light" | "dark", config?: () => Response }} [options]
 */
function install({ embedded = true, prefers = "light", config } = {}) {
  const saved = Object.fromEntries(["window", "document", "fetch"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  /** @type {Function[]} */
  let messageListeners = [];
  /** @type {Function[]} */
  let mediaListeners = [];
  /** @type {{ message: any, targetOrigin: string }[]} */
  const posted = [];
  const parent = {
    /** @param {any} message @param {string} targetOrigin */
    postMessage(message, targetOrigin) {
      posted.push({ message, targetOrigin });
    },
  };
  const media = {
    matches: prefers === "dark",
    /** @param {string} _type @param {Function} listener */
    addEventListener: (_type, listener) => mediaListeners.push(listener),
    /** @param {string} _type @param {Function} listener */
    removeEventListener: (_type, listener) => (mediaListeners = mediaListeners.filter((l) => l !== listener)),
  };
  /** @type {any} */
  const window = {
    matchMedia: () => media,
    /** @param {string} type @param {Function} listener */
    addEventListener(type, listener) {
      if (type === "message") messageListeners.push(listener);
    },
    /** @param {string} type @param {Function} listener */
    removeEventListener(type, listener) {
      if (type === "message") messageListeners = messageListeners.filter((l) => l !== listener);
    },
  };
  window.parent = embedded ? parent : window;
  const classes = new Set();
  const root = {
    style: { colorScheme: "" },
    classList: {
      /** @param {string} name @param {boolean} on */
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
    },
  };
  let configReads = 0;
  Object.assign(globalThis, {
    window,
    document: { documentElement: root },
    fetch: async (/** @type {string} */ url) => {
      assert.equal(url, "/auth/config");
      configReads += 1;
      return config ? config() : Response.json({ issuer: ISSUER });
    },
  });
  restores.push(() => {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (/** @type {any} */ (globalThis))[name];
    }
  });
  return {
    parent,
    posted,
    /** @param {any} event */
    message: (event) => [...messageListeners].forEach((listener) => listener(event)),
    /** @param {boolean} dark */
    prefer: (dark) => {
      media.matches = dark;
      [...mediaListeners].forEach((listener) => listener());
    },
    theme: () => ({ dark: classes.has("dark"), colorScheme: root.style.colorScheme }),
    listeners: () => messageListeners.length + mediaListeners.length,
    configReads: () => configReads,
  };
}

describe("followTheme", () => {
  it("in a tab of its own, follows the browser's preference as it changes, and asks no one", async () => {
    const browser = install({ embedded: false, prefers: "dark" });
    const stop = followTheme();
    assert.deepEqual(browser.theme(), { dark: true, colorScheme: "dark" });
    browser.prefer(false);
    assert.deepEqual(browser.theme(), { dark: false, colorScheme: "light" });
    await tick();
    assert.deepEqual(browser.posted, []);
    assert.equal(browser.configReads(), 0);
    stop();
    assert.equal(browser.listeners(), 0);
  });

  it("embedded, asks 8loop at the issuer's origin and follows its theme, not the browser's, from its answer on", async () => {
    const browser = install({ prefers: "light" });
    /** @type {string[]} */
    const seen = [];
    const stop = followTheme({ onChange: (theme) => seen.push(theme) });
    assert.deepEqual(browser.theme(), { dark: false, colorScheme: "light" });
    await tick();
    await tick();
    assert.deepEqual(browser.posted, [{ message: { type: THEME_REQUEST_TYPE }, targetOrigin: ISSUER }]);

    browser.message({ source: browser.parent, origin: ISSUER, data: { type: THEME_TYPE, theme: "dark" } });
    assert.deepEqual(browser.theme(), { dark: true, colorScheme: "dark" });
    // 8loop's user chose dark: the browser's light preference no longer decides.
    browser.prefer(false);
    assert.deepEqual(browser.theme(), { dark: true, colorScheme: "dark" });
    browser.message({ source: browser.parent, origin: ISSUER, data: { type: THEME_TYPE, theme: "light" } });
    assert.deepEqual(seen, ["light", "dark", "light"]);
    stop();
    assert.equal(browser.listeners(), 0);
  });

  it("embedded, ignores a theme from anyone but the parent at the issuer's origin, or one it does not know", async () => {
    const browser = install({ prefers: "light" });
    followTheme({ issuer: `${ISSUER}/` });
    await tick();
    assert.equal(browser.configReads(), 0, "an issuer passed in is not read again");
    for (const event of [
      { source: browser.parent, origin: "https://evil.example", data: { type: THEME_TYPE, theme: "dark" } },
      { source: {}, origin: ISSUER, data: { type: THEME_TYPE, theme: "dark" } },
      { source: browser.parent, origin: ISSUER, data: { type: "8loop:auth-code", theme: "dark" } },
      { source: browser.parent, origin: ISSUER, data: { type: THEME_TYPE, theme: "purple" } },
      { source: browser.parent, origin: ISSUER, data: null },
    ]) {
      browser.message(event);
      assert.deepEqual(browser.theme(), { dark: false, colorScheme: "light" }, JSON.stringify(event.data));
    }
  });

  it("embedded with no issuer to trust, keeps the browser's preference and asks no one", async () => {
    const browser = install({ prefers: "dark", config: () => new Response("", { status: 503 }) });
    followTheme();
    await tick();
    await tick();
    assert.deepEqual(browser.posted, []);
    assert.deepEqual(browser.theme(), { dark: true, colorScheme: "dark" });
    browser.prefer(false);
    assert.deepEqual(browser.theme(), { dark: false, colorScheme: "light" });
  });

  it("embedded under an issuer with an opaque origin, keeps the browser's preference and asks no one", async () => {
    const browser = install({ prefers: "dark" });
    followTheme({ issuer: "data:text/plain,8loop" });
    await tick();
    await tick();
    assert.deepEqual(browser.posted, []);
    assert.equal(browser.listeners(), 1, "only the browser's preference is listened to");
    assert.deepEqual(browser.theme(), { dark: true, colorScheme: "dark" });
  });

  it("stopped before the issuer is known, it never listens or asks", async () => {
    const browser = install();
    const stop = followTheme();
    stop();
    await tick();
    await tick();
    assert.deepEqual(browser.posted, []);
    assert.equal(browser.listeners(), 0);
  });

  it("without a DOM, it does nothing", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "window");
    delete (/** @type {any} */ (globalThis)).window;
    try {
      followTheme()();
    } finally {
      if (saved) Object.defineProperty(globalThis, "window", saved);
    }
  });
});
