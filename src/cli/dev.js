/**
 * `app-kit dev [dir]`: runs an app on the developer's machine. It starts a Postgres through Docker
 * Compose and the kit's local OIDC signer, then runs the app's `npm run dev` with the environment
 * the platform would give it, pointed at those two. On Ctrl-C, or when the app exits, it stops
 * what it started; the database's volume is kept for the next run.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

export const COMPOSE_FILE = fileURLToPath(new URL("./compose.yaml", import.meta.url));
const DEFAULT_PORT = "8080";
const STOP_GRACE_MS = 10_000;

/**
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null }} Exit
 * @typedef {{ done: Promise<Exit>, kill(signal?: NodeJS.Signals): void }} Child
 * @typedef {(command: string, args: string[], options: { cwd?: string, env?: NodeJS.ProcessEnv }) => Child} Runner
 * @typedef {{ issuer: string, clientId: string, tenantId: string, close(): Promise<void> }} Signer
 * @typedef {{
 *   runner?: Runner,
 *   freePort?: () => Promise<number>,
 *   startSigner?: (options: { env: NodeJS.ProcessEnv }) => Promise<Signer>,
 *   onInterrupt?: (handler: () => void) => () => void,
 *   env?: NodeJS.ProcessEnv,
 *   stderr?: NodeJS.WritableStream,
 *   stopGraceMs?: number,
 * }} DevDeps
 */

/**
 * The Compose project for a checkout of an app: named after the app, and told apart by a hash of
 * the checkout's real path, so two checkouts of one app never share a database or stop each
 * other's, and one checkout finds its own again on the next run.
 * @param {string} app
 * @param {string} checkout the checkout's real path
 */
export function projectName(app, checkout) {
  const slug = app.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const hash = createHash("sha256").update(checkout).digest("hex").slice(0, 8);
  return `app-kit-${slug || "app"}-${hash}`;
}

/**
 * The `docker compose` command line for one action on the app's project.
 * @param {string} project
 * @param {"up" | "down"} action
 * @param {NodeJS.ProcessEnv} [env] APP_KIT_DOCKER names another engine, such as podman.
 * @returns {[string, string[]]}
 */
export function composeCommand(project, action, env = process.env) {
  const base = ["compose", "-p", project, "-f", COMPOSE_FILE];
  return [env.APP_KIT_DOCKER || "docker", action === "up" ? [...base, "up", "-d", "--wait"] : [...base, "down"]];
}

/**
 * The environment `npm run dev` runs with. The shell may set PORT, PUBLIC_URL, SESSION_SECRET
 * and HOOK_SECRET; the names that must match what `app-kit dev` started, it sets itself. The
 * shell's OIDC_ISSUER, the tenant, becomes EIGHTLOOP_API_ORIGIN, since OIDC_ISSUER is now the
 * local signer.
 * @param {{ base: NodeJS.ProcessEnv, app: { app: string, dc?: string, env?: Record<string, string> }, pgPort: number, signer: Signer }} input
 * @returns {NodeJS.ProcessEnv}
 */
export function buildDevEnv({ base, app, pgPort, signer }) {
  const port = base.PORT || DEFAULT_PORT;
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...(app.env ?? {}), ...base };
  // The tick needs Google's token, which no local run has.
  delete env.PLATFORM_TICK_SA;
  return {
    ...env,
    PORT: port,
    PUBLIC_URL: base.PUBLIC_URL || `http://localhost:${port}`,
    SESSION_SECRET: base.SESSION_SECRET || randomBytes(32).toString("base64url"),
    HOOK_SECRET: base.HOOK_SECRET || randomBytes(32).toString("base64url"),
    APP_ENV: "development",
    NODE_ENV: "development",
    APP_NAME: app.app,
    APP_DC: app.dc ?? "in",
    DATABASE_URL: `postgres://app@127.0.0.1:${pgPort}/app`,
    EIGHTLOOP_API_ORIGIN: base.EIGHTLOOP_API_ORIGIN || base.OIDC_ISSUER || "",
    OIDC_ISSUER: signer.issuer,
    OIDC_CLIENT_ID: signer.clientId,
    TENANT_ID: signer.tenantId,
  };
}

/**
 * Reads the app's name, DC and env from app.yaml, falling back to the directory's name.
 * @param {string} dir
 */
export async function readApp(dir) {
  let doc;
  try {
    doc = parseYaml(await readFile(path.join(dir, "app.yaml"), "utf8"));
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") throw err;
  }
  const app = typeof doc?.app === "string" ? doc.app : path.basename(path.resolve(dir));
  /** @type {Record<string, string>} */
  const env = {};
  if (doc?.env && typeof doc.env === "object") {
    for (const [k, v] of Object.entries(doc.env)) if (typeof v === "string") env[k] = v;
  }
  return { app, dc: typeof doc?.dc === "string" ? doc.dc : undefined, env };
}

/**
 * Runs the app until it exits or is interrupted, and returns its exit code.
 * @param {string} dir
 * @param {DevDeps} [deps]
 * @returns {Promise<number>}
 */
export async function dev(dir, deps = {}) {
  const runner = deps.runner ?? spawnRunner;
  const freePort = deps.freePort ?? findFreePort;
  const startSigner = deps.startSigner ?? defaultStartSigner;
  const onInterrupt = deps.onInterrupt ?? onProcessInterrupt;
  const base = deps.env ?? process.env;
  const stderr = deps.stderr ?? process.stderr;
  const say = (/** @type {string} */ line) => stderr.write(`app-kit dev: ${line}\n`);
  const cwd = path.resolve(dir);

  const app = await readApp(cwd);
  const project = projectName(app.app, await realpath(cwd));
  const pgPort = await freePort();
  const composeEnv = { ...base, APP_KIT_PG_PORT: String(pgPort) };

  /** @type {Array<() => Promise<unknown>>} */
  const cleanups = [];
  let interrupted = false;
  /** @type {Child | undefined} */
  let child;
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;
  const offInterrupt = onInterrupt(() => {
    interrupted = true;
    if (!child) return;
    child.kill("SIGINT");
    killTimer ??= setTimeout(() => child?.kill("SIGKILL"), deps.stopGraceMs ?? STOP_GRACE_MS);
  });

  try {
    say(`starting Postgres 17 (${project}) on 127.0.0.1:${pgPort}`);
    const [docker, upArgs] = composeCommand(project, "up", base);
    cleanups.push(async () => {
      const [, downArgs] = composeCommand(project, "down", base);
      say(`stopping Postgres (${project})`);
      const down = await runner(docker, downArgs, { env: composeEnv }).done;
      if (down.code !== 0) {
        throw new Error(`${docker} compose down failed (${down.signal ?? `exit ${down.code}`}); Postgres (${project}) may still be running`);
      }
    });
    const up = await runner(docker, upArgs, { env: composeEnv }).done;
    if (up.code !== 0) throw new Error(`${docker} compose up failed (exit ${up.code}); is Docker running?`);
    if (interrupted) return 130;

    const signer = await startSigner({ env: { ...base, APP_ENV: "development" } });
    cleanups.push(() => signer.close());
    say(`local sign-in at ${signer.issuer} (client ${signer.clientId}, tenant ${signer.tenantId})`);
    if (interrupted) return 130;

    const env = buildDevEnv({ base, app, pgPort, signer });
    say(`npm run dev on ${env.PUBLIC_URL}`);
    child = runner("npm", ["run", "dev"], { cwd, env });
    const exit = await child.done;
    // The app has exited: a signal during the teardown below only marks the run interrupted.
    child = undefined;
    clearTimeout(killTimer);
    if (interrupted) return 130;
    return exit.code ?? 1;
  } finally {
    // Kept until the cleanups end, so a second Ctrl-C cannot kill the CLI before compose down.
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (err) {
        say(`cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    offInterrupt();
  }
}

/**
 * The CLI entry.
 * @param {string[]} args
 */
export async function runDev(args) {
  return dev(args[0] ?? ".");
}

/** @type {Runner} */
function spawnRunner(command, args, options) {
  const proc = spawn(command, args, { ...options, stdio: "inherit" });
  const done = new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { done: /** @type {Promise<Exit>} */ (done), kill: (signal) => proc.kill(signal) };
}

/** @returns {Promise<number>} */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
      server.close(() => resolve(port));
    });
  });
}

/** @param {{ env: NodeJS.ProcessEnv }} options */
async function defaultStartSigner(options) {
  const { startDevSigner } = await import("../auth/index.js");
  return startDevSigner(options);
}

/**
 * Ctrl-C reaches `npm run dev` from the terminal by itself; the handler keeps this process alive
 * to stop the database and the signer once the app has exited.
 * @param {() => void} handler
 */
function onProcessInterrupt(handler) {
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}
