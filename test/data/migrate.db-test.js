import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, describe, test } from "node:test";
import pg from "pg";
import { freshDatabase } from "./support/fresh-db.js";

const startApp = fileURLToPath(new URL("./support/start-app.js", import.meta.url));
const APP_ENV = {
  OIDC_ISSUER: "https://issuer.example.com",
  OIDC_CLIENT_ID: "app-client",
  TENANT_ID: "1",
  SESSION_SECRET: "s".repeat(64),
  PUBLIC_URL: "https://acme.apps.example.com",
  PLATFORM_TICK_SA: "apps-tick@example.iam.gserviceaccount.com",
};

/** @param {Record<string, string>} files */
async function migrationsDir(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kit-migrate-"));
  for (const [name, sql] of Object.entries(files)) await writeFile(path.join(dir, name), sql);
  return dir;
}

/**
 * Starts an app in its own process against `url`.
 * @param {string} url
 * @param {string} dir
 * @returns {Promise<{ code: number | null, out: string }>}
 */
function runApp(url, dir) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [startApp, dir], {
      env: { ...process.env, ...APP_ENV, DATABASE_URL: url, LOG_LEVEL: "info" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (b) => (out += b));
    p.stderr.on("data", (b) => (out += b));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out }));
  });
}

describe("migrate", () => {
  /** @type {Awaited<ReturnType<typeof freshDatabase>>} */
  let fresh;
  /** @type {pg.Client} */
  let client;
  /** @type {string[]} */
  const dirs = [];

  before(async () => {
    fresh = await freshDatabase("kit_migrate");
    process.env.DATABASE_URL = fresh.url;
  });

  after(async () => {
    try {
      const { closePool } = await import("../../src/data/db.js");
      await closePool();
      if (fresh) {
        process.env.DATABASE_URL = fresh.adminUrl;
        await fresh.drop();
      }
    } finally {
      for (const d of dirs) await rm(d, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    await client?.end();
  });

  /** A fresh schema per test, so each starts with no migrations applied. */
  async function freshSchema() {
    const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
    const admin = new pg.Client({ connectionString: fresh.url });
    await admin.connect();
    await admin.query(`create schema ${schema}`);
    await admin.end();
    const url = new URL(fresh.url);
    url.searchParams.set("options", `-c search_path=${schema}`);
    client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    return { schema, url: url.toString() };
  }

  test("creates the kit's tables and applies each file once, in name order", async () => {
    const { closePool, migrate } = await import("../../src/data/db.js");
    const { url } = await freshSchema();
    process.env.DATABASE_URL = url;
    try {
      const dir = await migrationsDir({
        "002_b.sql": "insert into seq (n) values (2);",
        "001_a.sql": "create table seq (n int); insert into seq (n) values (1);",
        "README.md": "not a migration",
      });
      dirs.push(dir);
      assert.deepEqual(await migrate({ dir }), ["001_a.sql", "002_b.sql"]);
      assert.deepEqual(await migrate({ dir }), []);
      const { rows } = await client.query("select n from seq order by n");
      assert.deepEqual(rows.map((r) => r.n), [1, 2]);
      const applied = await client.query("select name, checksum from kit_migrations order by name");
      assert.deepEqual(applied.rows.map((r) => r.name), ["001_a.sql", "002_b.sql"]);
      assert.match(applied.rows[0].checksum, /^[0-9a-f]{64}$/);

      const columns = await client.query(
        `select table_name, column_name, data_type, is_nullable from information_schema.columns
         where table_schema = current_schema() and table_name = 'kit_seen_jti' order by ordinal_position`,
      );
      assert.deepEqual(columns.rows, [
        { table_name: "kit_seen_jti", column_name: "jti", data_type: "text", is_nullable: "NO" },
        { table_name: "kit_seen_jti", column_name: "expires_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      ]);
      const pk = await client.query(
        `select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
         where i.indrelid = 'kit_seen_jti'::regclass and i.indisprimary`,
      );
      assert.deepEqual(pk.rows, [{ attname: "jti" }]);
    } finally {
      await closePool();
      process.env.DATABASE_URL = fresh.url;
    }
  });

  test("with no migrations directory creates only the kit's tables", async () => {
    const { closePool, migrate } = await import("../../src/data/db.js");
    const { url } = await freshSchema();
    process.env.DATABASE_URL = url;
    try {
      const parent = await mkdtemp(path.join(os.tmpdir(), "kit-no-dir-"));
      dirs.push(parent);
      assert.deepEqual(await migrate({ dir: path.join(parent, "migrations") }), []);
      const { rows } = await client.query(
        "select table_name from information_schema.tables where table_schema = current_schema() order by table_name",
      );
      assert.deepEqual(rows.map((r) => r.table_name), ["kit_migrations", "kit_schedules", "kit_seen_jti"]);
    } finally {
      await closePool();
      process.env.DATABASE_URL = fresh.url;
    }
  });

  test("two instances starting at once apply each file exactly once", async () => {
    const { url } = await freshSchema();
    const dir = await migrationsDir({
      "001_slow.sql": "select pg_sleep(0.5); create table once (n int); insert into once values (1);",
      "002_next.sql": "insert into once values (2);",
    });
    dirs.push(dir);
    const [a, b] = await Promise.all([runApp(url, dir), runApp(url, dir)]);
    assert.equal(a.code, 0, a.out);
    assert.equal(b.code, 0, b.out);
    const { rows } = await client.query("select n from once order by n");
    assert.deepEqual(rows.map((r) => r.n), [1, 2]);
    const applied = await client.query("select name from kit_migrations order by name");
    assert.deepEqual(applied.rows.map((r) => r.name), ["001_slow.sql", "002_next.sql"]);
    const lines = `${a.out}\n${b.out}`.split("\n").filter((l) => l.includes('"migrate.applied"'));
    assert.equal(lines.length, 2, "each file is logged applied by one instance");
  });

  test("a failing file leaves nothing of itself behind and the server exits non-zero", async () => {
    const { closePool, migrate } = await import("../../src/data/db.js");
    const { url } = await freshSchema();
    const dir = await migrationsDir({
      "001_ok.sql": "create table kept (n int);",
      "002_bad.sql": "create table half (n int); insert into half values (1); insert into no_such_table values (1);",
      "003_after.sql": "create table after_bad (n int);",
    });
    dirs.push(dir);
    const r = await runApp(url, dir);
    assert.ok(typeof r.code === "number" && r.code !== 0, r.out);
    assert.match(r.out, /"migrate\.failed"/);
    assert.match(r.out, /002_bad\.sql/);
    assert.doesNotMatch(r.out, /server\.started/);
    const tables = await client.query(
      "select table_name from information_schema.tables where table_schema = current_schema() and table_name in ('kept', 'half', 'after_bad')",
    );
    assert.deepEqual(tables.rows.map((t) => t.table_name), ["kept"]);
    const applied = await client.query("select name from kit_migrations order by name");
    assert.deepEqual(applied.rows.map((row) => row.name), ["001_ok.sql"]);

    // The lock went with the failed attempt: the fixed file applies at the next start.
    await writeFile(path.join(dir, "002_bad.sql"), "create table half (n int);");
    process.env.DATABASE_URL = url;
    try {
      assert.deepEqual(await migrate({ dir }), ["002_bad.sql", "003_after.sql"]);
    } finally {
      await closePool();
      process.env.DATABASE_URL = fresh.url;
    }
  });

  test("a migration that would end its own transaction is refused before any of it runs", async () => {
    const { closePool, migrate, getPool } = await import("../../src/data/db.js");
    const { url } = await freshSchema();
    process.env.DATABASE_URL = url;
    try {
      const dir = await migrationsDir({ "001_split.sql": "create table early (n int);\ncommit;\ncreate table late (n int);" });
      dirs.push(dir);
      await assert.rejects(migrate({ dir }), /^Error: migration 001_split\.sql failed: it has a COMMIT statement/);
      const { rows } = await getPool().query(
        "select (to_regclass('early') is null) as no_table, (select count(*)::int from kit_migrations) as recorded",
      );
      assert.deepEqual(rows[0], { no_table: true, recorded: 0 });
    } finally {
      await closePool();
      process.env.DATABASE_URL = fresh.url;
    }
  });

  test("an in-process failure rejects naming the file and releases the lock", async () => {
    const { closePool, migrate, getPool } = await import("../../src/data/db.js");
    const { url } = await freshSchema();
    process.env.DATABASE_URL = url;
    try {
      const dir = await migrationsDir({ "001_bad.sql": "select * from no_such_table;" });
      dirs.push(dir);
      await assert.rejects(migrate({ dir }), (err) => {
        assert.match(
          /** @type {Error} */ (err).message,
          /^migration 001_bad\.sql failed: relation "no_such_table" does not exist/,
        );
        return true;
      });
      const { rows } = await getPool().query(
        `select count(*)::int as held from pg_locks
          where locktype = 'advisory' and granted and objsubid = 1
            and database = (select oid from pg_database where datname = current_database())
            and ((classid::bigint << 32) | objid::bigint) = hashtextextended('app-kit.migrate', 0)`,
      );
      assert.equal(rows[0].held, 0);
    } finally {
      await closePool();
      process.env.DATABASE_URL = fresh.url;
    }
  });

  test("a data exception rejects with its SQLSTATE, never the value Postgres quoted", async () => {
    const { closePool, migrate } = await import("../../src/data/db.js");
    const { url } = await freshSchema();
    process.env.DATABASE_URL = url;
    try {
      const dir = await migrationsDir({ "001_cast.sql": "select 'asha@example.com'::int;" });
      dirs.push(dir);
      await assert.rejects(migrate({ dir }), (err) => {
        const error = /** @type {Error & { code?: string }} */ (err);
        assert.match(error.message, /^migration 001_cast\.sql failed: database data exception 22P02$/);
        assert.equal(error.code, "22P02");
        assert.equal(error.cause, undefined);
        return true;
      });
    } finally {
      await closePool();
      process.env.DATABASE_URL = fresh.url;
    }
  });
});
