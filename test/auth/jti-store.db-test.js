import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { createDbJtiStore } from "../../src/auth/jti-store.js";

const adminUrl = process.env.DATABASE_URL;
if (!adminUrl) throw new Error("DATABASE_URL is not set");

describe("the seen-jti store in Postgres", () => {
  const database = `kit_jti_${randomBytes(4).toString("hex")}`;
  /** @type {pg.Client} */
  let admin;
  /** @type {typeof import("../../src/data/db.js")} */
  let data;
  let migrations = "";

  before(async () => {
    admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    const url = new URL(adminUrl);
    url.pathname = `/${database}`;
    // The kit's pool reads DATABASE_URL on first use, so it is pointed at the fresh database first.
    process.env.DATABASE_URL = url.toString();
    data = await import("../../src/data/db.js");
    migrations = await mkdtemp(path.join(os.tmpdir(), "kit-migrations-"));
    await data.migrate({ dir: migrations });
  });

  after(async () => {
    try {
      await data?.closePool();
      process.env.DATABASE_URL = adminUrl;
      await admin.query(`drop database if exists ${database} with (force)`);
    } finally {
      try {
        await admin.end();
      } finally {
        if (migrations) await rm(migrations, { recursive: true, force: true });
      }
    }
  });

  const query = (/** @type {string} */ text, /** @type {unknown[]} */ params) => data.db.query(text, params);

  it("records an unseen jti and refuses it the second time, keeping it until the time given", async () => {
    const store = createDbJtiStore(query);
    const keepUntil = new Date(Date.now() + 360_000);
    assert.equal(await store.claim("jti-1", keepUntil), true);
    assert.equal(await store.claim("jti-1", keepUntil), false);
    const { rows } = await query("select expires_at from kit_seen_jti where jti = $1", ["jti-1"]);
    assert.equal(rows[0].expires_at.getTime(), keepUntil.getTime());
  });

  it("lets exactly one of two instances claim the same jti at once", async () => {
    const first = createDbJtiStore(query);
    const second = createDbJtiStore(query);
    const keepUntil = new Date(Date.now() + 360_000);
    const results = await Promise.all([first.claim("jti-race", keepUntil), second.claim("jti-race", keepUntil)]);
    assert.deepEqual(results.sort(), [false, true]);
  });

  it("sweeps ids whose keep-until has passed, at most once a minute", async () => {
    await query("insert into kit_seen_jti (jti, expires_at) values ($1, now() - interval '1 minute')", ["jti-old"]);
    let now = 1_000_000;
    const store = createDbJtiStore(query, { now: () => now });
    await store.claim("jti-new-1", new Date(Date.now() + 360_000));
    let { rowCount } = await query("select 1 from kit_seen_jti where jti = $1", ["jti-old"]);
    assert.equal(rowCount, 0);

    await query("insert into kit_seen_jti (jti, expires_at) values ($1, now() - interval '1 minute')", ["jti-old-2"]);
    now += 30_000;
    await store.claim("jti-new-2", new Date(Date.now() + 360_000));
    ({ rowCount } = await query("select 1 from kit_seen_jti where jti = $1", ["jti-old-2"]));
    assert.equal(rowCount, 1, "no second sweep within the minute");
    now += 30_000;
    await store.claim("jti-new-3", new Date(Date.now() + 360_000));
    ({ rowCount } = await query("select 1 from kit_seen_jti where jti = $1", ["jti-old-2"]));
    assert.equal(rowCount, 0);
  });

  it("refuses a jti whose keep-until has passed, so one swept away cannot be claimed again", async () => {
    const store = createDbJtiStore(query);
    // Postgres's clock decides whether it has passed, so the expiry is read from it.
    const { rows } = await query("select now() - interval '1 second' as expired_at", []);
    assert.equal(await store.claim("jti-late", rows[0].expired_at), false);
    const { rowCount } = await query("select 1 from kit_seen_jti where jti = $1", ["jti-late"]);
    assert.equal(rowCount, 0);
  });
});
