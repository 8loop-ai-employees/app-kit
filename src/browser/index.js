/**
 * `@8loop/app-kit/browser`: the SPA's side of sign-in. `signIn()` gets an ID token from 8loop
 * through the vendored portals-kit SDK (silently when embedded, by a top-level redirect in a tab of
 * its own), trades it at the app's `/auth/session` for an app session token, and keeps that in
 * memory and in this frame's `sessionStorage`. `apiFetch()` sends it as a bearer. `followTheme()`
 * keeps the app light or dark as 8loop is around it.
 */
import { AuthError, createAuthClient, isEmbedded } from "./8loop-app-sdk.js";

export * from "./8loop-app-sdk.js";
export { THEME_REQUEST_TYPE, THEME_TYPE, followTheme } from "./theme.js";

/**
 * `./8loop-app-sdk.js` is `docs/portals-kit/8loop-app-sdk.js` from 8loop at this commit, unchanged;
 * a test holds the file to this digest.
 */
export const SDK_COMMIT = "470a5a7b40c7b61cd8b25242fbd38d0b23c3fa4c";
export const SDK_SHA256 = "412746d9dce7f47e35673b956857ed09eefba5829fe701d244ad37a9ae2d4bd2";

export const SIGN_IN_SCOPE = "openid profile email roles";

/** The SDK's own default; 8loop answers nothing at all when it refuses. */
export const HANDSHAKE_TIMEOUT_MS = 8_000;

const SESSION_STORAGE_KEY = "8loop:app-session";
const RETURN_TO_STORAGE_KEY = "8loop:return-to";
/** A token this close to its expiry is renewed before a call rather than after its 401. */
const EXPIRY_MARGIN_SECONDS = 30;

/**
 * @typedef {object} AppSession
 * @property {string} token
 * @property {number} expiresAt  Unix seconds
 * @property {{ sub: string, tid: string, name?: string, email?: string, roles: string[] }} user
 */

/**
 * @param {object} [options]
 * @param {string} [options.configUrl]
 * @param {string} [options.sessionUrl]
 * @param {number} [options.handshakeTimeoutMs]
 * @param {() => number} [options.now]  milliseconds
 */
export function createKit({
  configUrl = "/auth/config",
  sessionUrl = "/auth/session",
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  /** @type {Promise<any> | null} */
  let configPromise = null;
  /** @type {ReturnType<typeof createAuthClient> | null} */
  let client = null;
  /** @type {AppSession | null} */
  let session = null;
  /** @type {Promise<AppSession> | null} */
  let signingIn = null;
  /** @type {any} */
  let signInPrompt = null;
  /** Bumped by signOut, so a sign-in already under way when it is called keeps nothing. */
  let generation = 0;

  const loadConfig = () => {
    configPromise ??= globalThis.fetch(configUrl).then(async (response) => {
      if (!response.ok) throw new AuthError("configuration_error", `${configUrl} answered ${response.status}`);
      return response.json();
    });
    configPromise.catch(() => {
      configPromise = null;
    });
    return configPromise;
  };

  const authClient = async () => {
    if (client) return client;
    const config = await loadConfig();
    client = createAuthClient({
      issuer: config.issuer,
      clientId: config.clientId,
      redirectUri: config.redirectUri,
      tenantId: config.tenantId,
      scope: SIGN_IN_SCOPE,
      timeoutMs: handshakeTimeoutMs,
    });
    return client;
  };

  const storage = () => {
    try {
      return globalThis.sessionStorage ?? null;
    } catch {
      return null;
    }
  };

  /**
   * Holds the session in memory, and in `sessionStorage` when it can: a full or refused store
   * costs only the session's survival across a reload.
   * @param {AppSession | null} value
   */
  const keep = (value) => {
    session = value;
    const store = storage();
    if (!store) return;
    try {
      if (value) store.setItem(SESSION_STORAGE_KEY, JSON.stringify(value));
      else store.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // The in-memory session stands.
    }
  };

  /** @returns {AppSession | null} */
  const current = () => {
    if (!session) {
      try {
        session = JSON.parse(storage()?.getItem(SESSION_STORAGE_KEY) ?? "null");
      } catch {
        session = null;
      }
    }
    if (session && session.expiresAt - EXPIRY_MARGIN_SECONDS <= now() / 1000) keep(null);
    return session;
  };

  const isCallback = (/** @type {string} */ redirectUri) => {
    const location = globalThis.window.location;
    if (new URL(redirectUri).pathname !== location.pathname) return false;
    const params = new URLSearchParams(location.search);
    return params.has("code") || params.has("error");
  };

  /**
   * @param {string} idToken
   * @param {number} started  the generation the sign-in began in
   */
  const exchange = async (idToken, started) => {
    const response = await globalThis.fetch(sessionUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id_token: idToken }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new AuthError(body.error ?? "session_refused", `${sessionUrl} answered ${response.status}`);
    if (started !== generation) throw new AuthError("signed_out", "signOut() was called while this sign-in was under way");
    /** @type {AppSession} */
    const value = { token: body.token, expiresAt: body.expires_at, user: body.user };
    keep(value);
    return value;
  };

  const run = async () => {
    const started = generation;
    const config = await loadConfig();
    const auth = await authClient();
    const window = globalThis.window;

    if (isCallback(config.redirectUri)) {
      const idSession = await auth.handleRedirectCallback();
      if (!idSession?.id_token) throw new AuthError("invalid_callback", "the sign-in callback carried no authorization code");
      const value = await exchange(idSession.id_token, started);
      const returnTo = storage()?.getItem(RETURN_TO_STORAGE_KEY) ?? "/";
      storage()?.removeItem(RETURN_TO_STORAGE_KEY);
      // Absolute, so a saved path starting "//" stays a path on this origin rather than a host.
      globalThis.history.replaceState(null, "", `${window.location.origin}${returnTo.startsWith("/") ? returnTo : "/"}`);
      return value;
    }

    if (isEmbedded()) {
      let idSession;
      try {
        idSession = await auth.authorizeEmbedded();
      } catch (error) {
        // 8loop's sign-in page refuses to be framed, so the way on is a tab of the app's own.
        if (error instanceof AuthError && error.code === "handshake_timeout") showSignInPrompt(window.location.href);
        throw error;
      }
      hideSignInPrompt();
      return exchange(idSession.id_token, started);
    }

    const { pathname, search, hash } = window.location;
    storage()?.setItem(RETURN_TO_STORAGE_KEY, `${pathname}${search}${hash}`);
    return /** @type {Promise<AppSession>} */ (auth.startRedirectLogin());
  };

  /**
   * Signs in and resolves the app session. Concurrent calls share one sign-in. Embedded, it is
   * silent; if 8loop does not answer in time it shows a "Sign in" button that opens the app in a
   * new tab, and rejects with the `handshake_timeout` AuthError. In a tab of its own, it redirects
   * to 8loop and does not resolve; on the redirect's return to `/callback` it completes.
   *
   * @returns {Promise<AppSession>}
   */
  const signIn = () => {
    signingIn ??= run().finally(() => {
      signingIn = null;
    });
    return signingIn;
  };

  /**
   * `fetch` with the session's bearer, to the app's own origin only: a URL on another origin is
   * refused with the `cross_origin` AuthError before anything is sent. A 401 re-runs `signIn()` once,
   * unless another call has already renewed the session, and retries once; a second 401 is returned
   * as it is.
   *
   * @param {RequestInfo | URL} input
   * @param {RequestInit} [init]
   * @returns {Promise<Response>}
   */
  const apiFetch = async (input, init = {}) => {
    const location = globalThis.window?.location;
    const target = new URL(input instanceof Request ? input.url : String(input), location?.href);
    if (location && target.origin !== location.origin) {
      throw new AuthError("cross_origin", `apiFetch sends the app's session only to the app's own origin, not to ${target.origin}`);
    }
    // The checked URL, not the input: a relative one would be resolved again against the document's
    // base. The first send reads the body, a stream included; the retry sends a copy taken before it.
    const request = new Request(input instanceof Request ? input : target.href, init);
    const spare = request.clone();
    const send = (/** @type {AppSession} */ value, /** @type {Request} */ outgoing) => {
      const headers = new Headers(outgoing.headers);
      headers.set("Authorization", `Bearer ${value.token}`);
      return globalThis.fetch(outgoing, { headers });
    };
    const used = current() ?? (await signIn());
    const first = await send(used, request);
    if (first.status !== 401) return first;
    if (current()?.token === used.token) keep(null);
    return send(current() ?? (await signIn()), spare);
  };

  /** @param {string} href */
  function showSignInPrompt(href) {
    const document = globalThis.document;
    if (signInPrompt || !document?.body) return;
    const box = document.createElement("div");
    box.setAttribute("data-8loop-sign-in", "");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "Sign in");
    box.style.cssText =
      "position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;" +
      "gap:12px;background:#fff;font:14px system-ui,sans-serif;z-index:2147483647";
    const text = document.createElement("p");
    text.textContent = "Sign in to continue. The app opens in a new tab.";
    const button = document.createElement("button");
    button.setAttribute("type", "button");
    button.textContent = "Sign in";
    button.addEventListener("click", () => {
      globalThis.window.open(href, "_blank", "noopener");
    });
    box.appendChild(text);
    box.appendChild(button);
    document.body.appendChild(box);
    signInPrompt = box;
  }

  function hideSignInPrompt() {
    signInPrompt?.remove();
    signInPrompt = null;
  }

  return {
    signIn,
    apiFetch,
    /** The signed-in user, or null. */
    get user() {
      return current()?.user ?? null;
    },
    /** Forgets this frame's session; the next call signs in again. */
    signOut() {
      generation += 1;
      keep(null);
    },
  };
}

/** @type {ReturnType<typeof createKit> | null} */
let defaultKit = null;
const kit = () => (defaultKit ??= createKit());

/**
 * Replaces the default kit's options. Call it before the first `signIn()` or `apiFetch()`.
 *
 * @param {Parameters<typeof createKit>[0]} options
 */
export function configure(options) {
  defaultKit = createKit(options);
}

/** @returns {Promise<AppSession>} */
export const signIn = () => kit().signIn();

/**
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init]
 */
export const apiFetch = (input, init) => kit().apiFetch(input, init);

/** The signed-in user, or null. */
export const currentUser = () => kit().user;

export const signOut = () => kit().signOut();
