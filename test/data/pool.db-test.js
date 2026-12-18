import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { freshDatabase } from "./support/fresh-db.js";

describe("the app's connection pool", () => {
  /** @type {Awaited<ReturnType<typeof freshDatabase>>} */
  let fresh;
  let migrations = "";
  /** @type {import("node:http").Server} */
  let server;
  /** @type {typeof import("../../src/data/db.js")} */
  let data;
  /** @type {typeof import("../../src/jobs/index.js")} */
  let jobsModule;

  before(async () => {
    fresh = await freshDatabase("kit_pool");
    Object.assign(process.env, {
      DATABASE_URL: fresh.url,
      OIDC_ISSUER: "https://issuer.example.com",
      OIDC_CLIENT_ID: "app-client",
      TENANT_ID: "1",
      SESSION_SECRET: "s".repeat(64),
      PUBLIC_URL: "https://acme.apps.example.com",
      PLATFORM_TICK_SA: "apps-tick@example.iam.gserviceaccount.com",
    });
    migrations = await mkdtemp(path.join(os.tmpdir(), "kit-pool-"));
    data = await import("../../src/data/db.js");
    jobsModule = await import("../../src/jobs/index.js");
    const { createApp } = await import("../../src/server/create-app.js");

    jobsModule.jobs.define("hold", async () => {
      await data.db.query("select pg_sleep(0.3)");
    });
    const app = createApp({
      migrationsDir: migrations,
      // More job slots than connections, so jobs, pg-boss and requests contend for the pool.
      deps: { startJobs: () => jobsModule.startJobs({ concurrency: 8 }) },
      signals: { once() {} },
      exit() {},
    });
    app.app.get("/busy", async (req, res) => {
      await data.db.query("select pg_sleep(0.2)");
      res.json({ ok: true });
    });
    server = await app.start({ port: 0, host: "127.0.0.1" });
  });

  after(async () => {
    try {
      await jobsModule?.drainJobs();
      await new Promise((resolve) => (server ? server.close(() => resolve(undefined)) : resolve(undefined)));
      await data?.closePool();
      await fresh?.drop();
    } finally {
      if (migrations) await rm(migrations, { recursive: true, force: true });
    }
  });

  test("a started app holds at most 5 connections while jobs, pg-boss and requests all want one", async () => {
    assert.equal(data.POOL_MAX, 5);
    for (let i = 0; i < 24; i++) await jobsModule.jobs.send("hold", { i });
    const address = /** @type {import("node:net").AddressInfo} */ (server.address());

    let peak = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        const { rows } = await fresh.admin.query("select count(*)::int as n from pg_stat_activity where datname = $1", [fresh.name]);
        peak = Math.max(peak, rows[0].n);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    /** @type {unknown} */
    let sampleError;
    // Caught at once, so a failed sample is not an unhandled rejection while the load runs.
    const sampled = sampler.catch((error) => {
      sampleError = error;
    });

    let tick;
    let answers;
    try {
      const requests = Array.from({ length: 20 }, () => fetch(`http://127.0.0.1:${address.port}/busy`).then((r) => r.json()));
      const queries = Array.from({ length: 20 }, () => data.db.query("select pg_sleep(0.1)"));
      [tick, answers] = await Promise.all([jobsModule.runTick(), Promise.all(requests), Promise.all(queries)]);
    } finally {
      // Stopped even when the load fails, so it cannot query the admin client teardown closes.
      sampling = false;
      await sampled;
    }
    if (sampleError) throw sampleError;

    assert.equal(tick.status, 200);
    assert.equal(tick.counts?.completed, 24);
    assert.ok(answers.every((a) => a.ok));
    assert.ok(peak <= 5, `the database saw ${peak} connections from the app`);
    assert.ok(peak >= 4, `only ${peak} connections were in use: the test did not load the pool`);
  });
});
