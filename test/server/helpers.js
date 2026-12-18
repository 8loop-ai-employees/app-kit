import { EventEmitter } from "node:events";
import http from "node:http";

import { SignJWT, exportJWK, generateKeyPair } from "jose";

import { createMemoryJtiStore } from "../../src/auth/jti-store.js";
import { createLogger } from "../../src/log.js";
import { createApp } from "../../src/server/create-app.js";

export const ISSUER = "https://acme.8loop.ai";
export const CLIENT_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
export const TENANT_ID = "42";
export const SESSION_SECRET = "a".repeat(64);
export const HOOK_SECRET = "hook-secret-for-tests-0123456789";

/** A logger whose lines the test can read. */
export function captureLogger() {
  /** @type {Record<string, any>[]} */
  const lines = [];
  const logger = createLogger({
    write(chunk) {
      lines.push(JSON.parse(String(chunk)));
    },
  });
  return { logger, lines };
}

/**
 * An RSA signing key, a key set served by a fake `fetch`, and a signer for ID tokens.
 *
 * @param {{ kid?: string }} [options]
 */
export async function createIssuer({ kid = "key-1" } = {}) {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  const keys = [jwk];
  let jwksFetches = 0;

  /** @type {typeof fetch} */
  const fetchJwks = async (url) => {
    if (String(url) !== `${ISSUER}/oauth/jwks.json`) return new Response("not found", { status: 404 });
    jwksFetches += 1;
    return new Response(JSON.stringify({ keys }), { headers: { "Content-Type": "application/json" } });
  };

  /**
   * @param {Record<string, unknown>} [overrides]  a claim set to undefined is left out
   * @param {{ header?: Record<string, unknown>, key?: any }} [options]
   */
  const sign = async (overrides = {}, { header = {}, key = privateKey } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    /** @type {Record<string, unknown>} */
    const claims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: "7",
      tid: TENANT_ID,
      iat: now,
      exp: now + 300,
      jti: `jti-${Math.random().toString(36).slice(2)}`,
      name: "Asha Rao",
      email: "asha@example.com",
      roles: ["admin"],
      ...overrides,
    };
    for (const name of Object.keys(claims)) if (claims[name] === undefined) delete claims[name];
    return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid, ...header }).sign(key);
  };

  return {
    sign,
    fetch: fetchJwks,
    keys,
    privateKey,
    get jwksFetches() {
      return jwksFetches;
    },
  };
}

/** Dependencies `start()` and the drain call, recorded instead of run. */
export function stubDeps() {
  /** @type {string[]} */
  const calls = [];
  const record = (/** @type {string} */ name) => async () => {
    calls.push(name);
  };
  return {
    calls,
    deps: {
      migrate: record("migrate"),
      startJobs: record("startJobs"),
      drainJobs: record("drainJobs"),
      runTick: async () => {
        calls.push("runTick");
        return { status: 200 };
      },
      closePool: record("closePool"),
      assertNotPid1: () => {
        calls.push("assertNotPid1");
      },
      mountTick: (/** @type {import("express").Express} */ app) => {
        app.post("/_platform/tick", (req, res) => res.status(401).end());
      },
      query: async () => ({ rowCount: 1 }),
    },
  };
}

/**
 * `createApp()` with test configuration, a captured logger and stubbed dependencies.
 *
 * @param {Record<string, any>} [options]
 */
export function makeApp(options = {}) {
  const { logger, lines } = captureLogger();
  const { deps, calls } = stubDeps();
  const signals = new EventEmitter();
  /** @type {number[]} */
  const exits = [];
  const kit = createApp({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    tenantId: TENANT_ID,
    sessionSecret: SESSION_SECRET,
    hookSecret: HOOK_SECRET,
    distDir: "/nonexistent-dist",
    logger,
    jtiStore: createMemoryJtiStore(),
    signals,
    exit: (code) => {
      exits.push(code);
    },
    diskUsage: { statfs: async () => ({ blocks: 100, bfree: 75, bsize: 4096 }) },
    ...options,
    deps: { ...deps, ...options.deps },
  });
  return { ...kit, lines, calls, signals, exits };
}

/**
 * Listens on a free port and resolves its base URL and a close function.
 *
 * @param {import("express").Express | http.Server} appOrServer
 */
export async function listen(appOrServer) {
  const server = appOrServer instanceof http.Server ? appOrServer : http.createServer(appOrServer);
  if (!server.listening) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve(undefined);
      });
    });
  }
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve(undefined));
      }),
  };
}

/**
 * `start()` on a free port; resolves the base URL and a close function.
 *
 * @param {ReturnType<typeof makeApp>} kit
 */
export async function startOnFreePort(kit) {
  const server = await kit.start({ port: 0, host: "127.0.0.1" });
  return listen(server);
}
