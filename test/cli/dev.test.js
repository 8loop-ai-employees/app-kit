import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, test } from "node:test";
import { parse as parseYaml } from "yaml";
import { COMPOSE_FILE, buildDevEnv, composeCommand, dev, projectName, readApp } from "../../src/cli/dev.js";

const temps = [];
after(async () => {
  await Promise.all(temps.map((t) => rm(t, { recursive: true, force: true })));
});

async function appDir(yaml = "app: clinic-dashboard\ndc: us\nenv:\n  FEATURE_REPORTS: \"on\"\n") {
  const dir = await mkdtemp(path.join(tmpdir(), "app-kit-dev-"));
  temps.push(dir);
  if (yaml !== null) await writeFile(path.join(dir, "app.yaml"), yaml);
  return dir;
}

const SIGNER = { issuer: "http://127.0.0.1:41234", clientId: "local-app", tenantId: "1" };

/**
 * A runner that records each command; `npm run dev` stays running until `finishApp` or a kill.
 * @param {{ upCode?: number }} [options]
 */
function fakeRunner({ upCode = 0, downCode = 0 } = {}) {
  /** @type {Array<{ command: string, args: string[], options: any, kills: string[] }>} */
  const calls = [];
  let finishApp = (/** @type {number} */ _code) => {};
  const runner = (command, args, options) => {
    const call = { command, args, options, kills: [] };
    calls.push(call);
    if (command === "npm") {
      let resolve;
      const done = new Promise((r) => (resolve = r));
      finishApp = (code) => resolve({ code, signal: null });
      return {
        done,
        kill: (signal) => {
          call.kills.push(signal);
          resolve({ code: null, signal });
        },
      };
    }
    const code = args.includes("up") ? upCode : downCode;
    return { done: Promise.resolve({ code, signal: null }), kill: () => {} };
  };
  return { runner, calls, finishApp: (code) => finishApp(code) };
}

function fakeSigner() {
  const state = { started: 0, closed: 0, env: undefined };
  const startSigner = async ({ env }) => {
    state.started++;
    state.env = env;
    return { ...SIGNER, close: async () => void state.closed++ };
  };
  return { startSigner, state };
}

function interrupts() {
  /** @type {(() => void) | undefined} */
  let handler;
  let removed = false;
  return {
    onInterrupt: (h) => {
      handler = h;
      return () => (removed = true);
    },
    fire: () => handler?.(),
    removed: () => removed,
  };
}

/** Polls until `cond` holds; dev() awaits the file system first, so the bound is generous. */
const waitFor = async (cond, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), "condition never held");
};

describe("app-kit dev", () => {
  test("the compose file is Postgres 17 on a port it is given, bound to localhost only", async () => {
    const compose = parseYaml(await readFile(COMPOSE_FILE, "utf8"));
    const pg = compose.services.postgres;
    assert.equal(pg.image, "postgres:17");
    assert.deepEqual(pg.ports, ["127.0.0.1:${APP_KIT_PG_PORT:?app-kit dev sets APP_KIT_PG_PORT}:5432"]);
    assert.equal(pg.environment.POSTGRES_DB, "app");
    assert.equal(pg.environment.POSTGRES_USER, "app");
    assert.ok(pg.healthcheck.test.join(" ").includes("pg_isready -h 127.0.0.1 "));
    assert.deepEqual(pg.volumes, ["data:/var/lib/postgresql/data"]);
  });

  test("each checkout of each app gets its own compose project, the same on every run", () => {
    assert.match(projectName("clinic-dashboard", "/src/a"), /^app-kit-clinic-dashboard-[0-9a-f]{8}$/);
    assert.match(projectName("My App!", "/src/a"), /^app-kit-my-app-[0-9a-f]{8}$/);
    assert.notEqual(projectName("a-one", "/src/a"), projectName("a-two", "/src/a"));
    assert.notEqual(projectName("x", "/src/a"), projectName("x", "/src/b"));
    assert.equal(projectName("x", "/src/a"), projectName("x", "/src/a"));
  });

  test("the compose command lines", () => {
    assert.deepEqual(composeCommand("app-kit-x", "up", {}), ["docker", ["compose", "-p", "app-kit-x", "-f", COMPOSE_FILE, "up", "-d", "--wait"]]);
    assert.deepEqual(composeCommand("app-kit-x", "down", {}), ["docker", ["compose", "-p", "app-kit-x", "-f", COMPOSE_FILE, "down"]]);
    assert.equal(composeCommand("app-kit-x", "up", { APP_KIT_DOCKER: "podman" })[0], "podman");
  });

  test("the app's environment points at the database and signer it started", () => {
    const env = buildDevEnv({
      base: { PATH: "/bin", OIDC_ISSUER: "https://acme.8loop.ai", DATABASE_URL: "postgres://prod/db", PLATFORM_TICK_SA: "sa@x", EIGHTLOOP_API_KEY: "k" },
      app: { app: "clinic-dashboard", dc: "us", env: { FEATURE_REPORTS: "on" } },
      pgPort: 55432,
      signer: { ...SIGNER, close: async () => {} },
    });
    assert.equal(env.APP_ENV, "development");
    assert.equal(env.NODE_ENV, "development");
    assert.equal(env.DATABASE_URL, "postgres://app@127.0.0.1:55432/app");
    assert.equal(env.OIDC_ISSUER, SIGNER.issuer);
    assert.equal(env.EIGHTLOOP_API_ORIGIN, "https://acme.8loop.ai");
    assert.equal(env.OIDC_CLIENT_ID, SIGNER.clientId);
    assert.equal(env.TENANT_ID, SIGNER.tenantId);
    assert.equal(env.PORT, "8080");
    assert.equal(env.PUBLIC_URL, "http://localhost:8080");
    assert.equal(env.APP_NAME, "clinic-dashboard");
    assert.equal(env.APP_DC, "us");
    assert.equal(env.FEATURE_REPORTS, "on");
    assert.equal(env.EIGHTLOOP_API_KEY, "k");
    assert.equal(env.PATH, "/bin");
    assert.equal(env.PLATFORM_TICK_SA, undefined);
    assert.ok(env.SESSION_SECRET && env.SESSION_SECRET.length >= 40);
    assert.ok(env.HOOK_SECRET && env.HOOK_SECRET.length >= 40);
    assert.notEqual(env.SESSION_SECRET, env.HOOK_SECRET);
  });

  test("the shell may set the port, URL and secrets; never what must match the services", () => {
    const env = buildDevEnv({
      base: { PORT: "3000", PUBLIC_URL: "http://app.localhost:3000", HOOK_SECRET: "h", SESSION_SECRET: "s", TENANT_ID: "99", APP_ENV: "production" },
      app: { app: "x", env: { PORT: "1", TENANT_ID: "7" } },
      pgPort: 1,
      signer: { ...SIGNER, close: async () => {} },
    });
    assert.equal(env.PORT, "3000");
    assert.equal(env.PUBLIC_URL, "http://app.localhost:3000");
    assert.equal(env.HOOK_SECRET, "h");
    assert.equal(env.SESSION_SECRET, "s");
    assert.equal(env.TENANT_ID, "1");
    assert.equal(env.APP_ENV, "development");
    assert.equal(env.APP_DC, "in");
  });

  test("readApp falls back to the directory's name without app.yaml", async () => {
    const dir = await appDir(null);
    assert.deepEqual(await readApp(dir), { app: path.basename(dir), dc: undefined, env: {} });
  });

  test("starts Postgres, then the signer, then npm run dev; stops both when the app exits", async () => {
    const dir = await appDir();
    const { runner, calls, finishApp } = fakeRunner();
    const { startSigner, state } = fakeSigner();
    const intr = interrupts();
    const stderr = new PassThrough();
    const run = dev(dir, { runner, startSigner, freePort: async () => 55432, onInterrupt: intr.onInterrupt, env: { PATH: "/bin" }, stderr });

    await waitFor(() => calls.some((c) => c.command === "npm"));
    const project = projectName("clinic-dashboard", await realpath(dir));
    assert.deepEqual(calls[0].command, "docker");
    assert.deepEqual(calls[0].args, ["compose", "-p", project, "-f", COMPOSE_FILE, "up", "-d", "--wait"]);
    assert.equal(calls[0].options.env.APP_KIT_PG_PORT, "55432");
    assert.equal(state.started, 1);
    assert.equal(state.env.APP_ENV, "development");

    const app = calls[1];
    assert.deepEqual([app.command, app.args, app.options.cwd], ["npm", ["run", "dev"], dir]);
    assert.equal(app.options.env.DATABASE_URL, "postgres://app@127.0.0.1:55432/app");
    assert.equal(app.options.env.OIDC_ISSUER, SIGNER.issuer);
    assert.equal(state.closed, 0);

    finishApp(3);
    assert.equal(await run, 3);
    assert.equal(state.closed, 1);
    assert.deepEqual(calls.at(-1).args, ["compose", "-p", project, "-f", COMPOSE_FILE, "down"]);
    assert.equal(calls.at(-1).options.env.APP_KIT_PG_PORT, "55432");
    assert.ok(intr.removed());
  });

  test("Ctrl-C stops the app, then the signer and Postgres", async () => {
    const dir = await appDir();
    const { runner, calls } = fakeRunner();
    const { startSigner, state } = fakeSigner();
    const intr = interrupts();
    const run = dev(dir, { runner, startSigner, freePort: async () => 1, onInterrupt: intr.onInterrupt, env: {}, stderr: new PassThrough() });

    await waitFor(() => calls.some((c) => c.command === "npm"));
    intr.fire();
    assert.equal(await run, 130);
    assert.deepEqual(calls.find((c) => c.command === "npm").kills, ["SIGINT"]);
    assert.equal(state.closed, 1);
    assert.equal(calls.at(-1).args.at(-1), "down");
  });

  test("a Ctrl-C during the teardown leaves the handler in place and compose down still runs", async () => {
    const dir = await appDir();
    const { runner, calls, finishApp } = fakeRunner();
    const intr = interrupts();
    let releaseClose = () => {};
    let closing = false;
    const startSigner = async () => ({
      ...SIGNER,
      close: () => {
        closing = true;
        return new Promise((resolve) => (releaseClose = () => resolve(undefined)));
      },
    });
    const run = dev(dir, { runner, startSigner, freePort: async () => 1, onInterrupt: intr.onInterrupt, env: {}, stderr: new PassThrough() });
    await waitFor(() => calls.some((c) => c.command === "npm"));
    finishApp(0);
    await waitFor(() => closing);
    assert.equal(intr.removed(), false);
    intr.fire();
    assert.deepEqual(calls.find((c) => c.command === "npm").kills, [], "the exited app is not signalled");
    releaseClose();
    assert.equal(await run, 0);
    assert.equal(calls.at(-1).args.at(-1), "down");
    assert.ok(intr.removed());
  });

  test("an app that ignores Ctrl-C is killed after the grace period", async () => {
    const dir = await appDir();
    const calls = [];
    let resolveApp;
    const runner = (command, args, options) => {
      const call = { command, args, options, kills: [] };
      calls.push(call);
      if (command !== "npm") return { done: Promise.resolve({ code: 0, signal: null }), kill: () => {} };
      return {
        done: new Promise((r) => (resolveApp = r)),
        kill: (signal) => {
          call.kills.push(signal);
          if (signal === "SIGKILL") resolveApp({ code: null, signal });
        },
      };
    };
    const intr = interrupts();
    const run = dev(dir, { runner, startSigner: fakeSigner().startSigner, freePort: async () => 1, onInterrupt: intr.onInterrupt, env: {}, stderr: new PassThrough(), stopGraceMs: 20 });
    await waitFor(() => calls.some((c) => c.command === "npm"));
    intr.fire();
    assert.equal(await run, 130);
    assert.deepEqual(calls.find((c) => c.command === "npm").kills, ["SIGINT", "SIGKILL"]);
  });

  test("a failed compose up starts neither the signer nor the app, and still runs down", async () => {
    const dir = await appDir();
    const { runner, calls } = fakeRunner({ upCode: 1 });
    const { startSigner, state } = fakeSigner();
    await assert.rejects(
      dev(dir, { runner, startSigner, freePort: async () => 1, onInterrupt: interrupts().onInterrupt, env: {}, stderr: new PassThrough() }),
      /compose up failed \(exit 1\); is Docker running\?/,
    );
    assert.equal(state.started, 0);
    assert.equal(calls.some((c) => c.command === "npm"), false);
    assert.equal(calls.at(-1).args.at(-1), "down");
  });

  test("a failed compose down is reported, and the app's exit code still returned", async () => {
    const dir = await appDir();
    const { runner, finishApp, calls } = fakeRunner({ downCode: 1 });
    const stderr = new PassThrough();
    const run = dev(dir, { runner, startSigner: fakeSigner().startSigner, freePort: async () => 1, onInterrupt: interrupts().onInterrupt, env: {}, stderr });
    await waitFor(() => calls.some((c) => c.command === "npm"));
    finishApp(0);
    assert.equal(await run, 0);
    assert.match(String(stderr.read()), /cleanup failed: docker compose down failed \(exit 1\); Postgres \(app-kit-clinic-dashboard-[0-9a-f]{8}\) may still be running/);
  });

  test("two checkouts of one app run under different projects", async () => {
    const projects = [];
    for (const dir of [await appDir(), await appDir()]) {
      const { runner, calls, finishApp } = fakeRunner();
      const run = dev(dir, { runner, startSigner: fakeSigner().startSigner, freePort: async () => 1, onInterrupt: interrupts().onInterrupt, env: {}, stderr: new PassThrough() });
      await waitFor(() => calls.some((c) => c.command === "npm"));
      finishApp(0);
      await run;
      projects.push(calls[0].args[2]);
    }
    assert.notEqual(projects[0], projects[1]);
  });

  test("the default signer is the kit's startDevSigner, serving discovery at the issuer the app is given", async (t) => {
    const { startDevSigner } = await import("../../src/auth/index.js");
    const signer = await startDevSigner({ env: { APP_ENV: "development" } });
    t.after(() => signer.close());
    const env = buildDevEnv({ base: {}, app: { app: "x" }, pgPort: 1, signer });
    const config = await (await fetch(`${env.OIDC_ISSUER}/.well-known/openid-configuration`)).json();
    assert.equal(config.issuer, env.OIDC_ISSUER);
    assert.ok(config.scopes_supported.includes("roles"));
    await assert.rejects(startDevSigner({ env: { APP_ENV: "production" } }), /APP_ENV=development/);
  });
});
