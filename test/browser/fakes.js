import { SignJWT, exportJWK, generateKeyPair } from "jose";

/** Just enough of a DOM element for the kit's sign-in prompt. */
export class FakeElement {
  /** @param {string} tag */
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    /** @type {FakeElement[]} */
    this.children = [];
    /** @type {Record<string, string>} */
    this.attributes = {};
    this.style = { cssText: "" };
    this.textContent = "";
    /** @type {Record<string, Function[]>} */
    this.listeners = {};
    /** @type {FakeElement | null} */
    this.parent = null;
  }

  /** @param {string} name @param {unknown} value */
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  /** @param {string} name */
  hasAttribute(name) {
    return name in this.attributes;
  }

  /** @param {FakeElement} child */
  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  /** @param {string} type @param {Function} listener */
  addEventListener(type, listener) {
    (this.listeners[type] ??= []).push(listener);
  }

  click() {
    for (const listener of this.listeners.click ?? []) listener({ type: "click", target: this });
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  /** @param {(element: FakeElement) => boolean} test @returns {FakeElement | undefined} */
  find(test) {
    for (const child of this.children) {
      if (test(child)) return child;
      const found = child.find(test);
      if (found) return found;
    }
    return undefined;
  }
}

export class FakeStorage {
  constructor() {
    /** @type {Map<string, string>} */
    this.items = new Map();
  }
  /** @param {string} key */
  getItem(key) {
    return this.items.get(key) ?? null;
  }
  /** @param {string} key @param {string} value */
  setItem(key, value) {
    this.items.set(key, String(value));
  }
  /** @param {string} key */
  removeItem(key) {
    this.items.delete(key);
  }
}

export const ISSUER = "https://acme.8loop.ai";
export const CLIENT_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
export const APP_ORIGIN = "https://reports.apps.in.8loop.org";
export const REDIRECT_URI = `${APP_ORIGIN}/callback`;

/**
 * A browser for the kit to run in: `window` (embedded in a fake 8loop parent, or at the top level),
 * `document`, `sessionStorage`, `history` and `fetch`, installed on `globalThis`, with 8loop's
 * OIDC endpoints and the app's server behind `fetch`.
 *
 * @param {object} options
 * @param {boolean} [options.embedded]
 * @param {boolean} [options.parentAnswers]  whether the 8loop parent answers the handshake
 * @param {string} [options.path]  the page's path and query
 * @param {(authorization: string | null, calls: number) => number} [options.api]  the app API's status
 */
export async function installBrowser({ embedded = true, parentAnswers = true, path = "/", api = () => 200 }) {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "key-1", alg: "RS256" };

  const saved = Object.fromEntries(
    ["window", "document", "sessionStorage", "history", "fetch"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );

  const state = {
    /** @type {any[]} */
    authRequests: [],
    /** @type {string[]} */
    assigned: [],
    /** @type {any[][]} */
    opened: [],
    /** @type {any[][]} */
    replaced: [],
    /** @type {(string | null)[]} */
    apiAuthorizations: [],
    /** @type {string[]} */
    apiBodies: [],
    sessionPosts: 0,
    tokenPosts: 0,
    /** @type {string | undefined} */
    nonce: undefined,
  };

  const url = new URL(path, APP_ORIGIN);
  /** @type {Function[]} */
  let messageListeners = [];

  const parent = {
    /** @param {any} message @param {string} targetOrigin */
    postMessage(message, targetOrigin) {
      state.authRequests.push({ message, targetOrigin });
      state.nonce = message.nonce;
      if (!parentAnswers) return;
      setTimeout(() => {
        const event = {
          origin: ISSUER,
          source: parent,
          data: {
            type: "8loop:auth-code",
            req_id: message.req_id,
            code: `code-${state.authRequests.length}`,
            issuer: ISSUER,
            client_id: CLIENT_ID,
            redirect_uri: REDIRECT_URI,
            state: message.state,
            expires_in: 60,
          },
        };
        for (const listener of [...messageListeners]) listener(event);
      }, 1);
    },
  };

  const window = {
    location: {
      origin: APP_ORIGIN,
      href: url.href,
      pathname: url.pathname,
      search: url.search,
      hash: "",
      /** @param {string} target */
      assign(target) {
        state.assigned.push(target);
      },
    },
    /** @param {string} type @param {Function} listener */
    addEventListener(type, listener) {
      if (type === "message") messageListeners.push(listener);
    },
    /** @param {string} type @param {Function} listener */
    removeEventListener(type, listener) {
      if (type === "message") messageListeners = messageListeners.filter((item) => item !== listener);
    },
    /** @param {...any} args */
    open(...args) {
      state.opened.push(args);
      return null;
    },
    /** @type {any} */
    parent: undefined,
  };
  window.parent = embedded ? parent : window;

  const document = {
    body: new FakeElement("body"),
    referrer: embedded ? `${ISSUER}/portals/1` : "",
    /** @param {string} tag */
    createElement: (tag) => new FakeElement(tag),
  };
  const sessionStorage = new FakeStorage();

  const signIdToken = () => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ tid: "42", nonce: state.nonce, roles: ["agent"], name: "Asha", email: "asha@example.com", jti: `j${now}` })
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("7")
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(privateKey);
  };

  /** @type {typeof fetch} */
  const fakeFetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : null;
    const target = new URL(request ? request.url : String(input), APP_ORIGIN);
    const json = (/** @type {unknown} */ body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    if (target.origin === ISSUER && target.pathname === "/oauth/jwks.json") return json({ keys: [jwk] });
    if (target.origin === ISSUER && target.pathname === "/oauth/token") {
      state.tokenPosts += 1;
      return json({ access_token: "at", token_type: "Bearer", expires_in: 900, id_token: await signIdToken() });
    }
    if (target.origin !== APP_ORIGIN) return json({ error: "unexpected host" }, 599);
    if (target.pathname === "/auth/config") {
      return json({ issuer: ISSUER, clientId: CLIENT_ID, tenantId: "42", redirectUri: REDIRECT_URI, scope: "openid profile email roles" });
    }
    if (target.pathname === "/auth/session") {
      if ((init.method ?? request?.method ?? "GET").toUpperCase() !== "POST") return json({ error: "method_not_allowed" }, 405);
      state.sessionPosts += 1;
      const body = JSON.parse(String(init.body));
      if (!body.id_token) return json({ error: "id_token_required" }, 400);
      return json({
        token: `session-${state.sessionPosts}`,
        token_type: "Bearer",
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user: { sub: "7", tid: "42", roles: ["agent"] },
      });
    }
    // Reading a Request's body uses it up, as a real fetch does.
    if (request) state.apiBodies.push(await request.text());
    const authorization = new Headers(init.headers ?? request?.headers).get("authorization");
    state.apiAuthorizations.push(authorization);
    const status = api(authorization, state.apiAuthorizations.length);
    return json(status === 200 ? { ok: true } : { error: "nope" }, status);
  };

  const install = (/** @type {string} */ name, /** @type {unknown} */ value) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  install("window", window);
  install("document", document);
  install("sessionStorage", sessionStorage);
  install("history", {
    /** @param {...any} args */
    replaceState(...args) {
      state.replaced.push(args);
    },
  });
  install("fetch", fakeFetch);

  return {
    state,
    window,
    document,
    sessionStorage,
    restore() {
      for (const [name, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (/** @type {any} */ (globalThis))[name];
      }
    },
  };
}
