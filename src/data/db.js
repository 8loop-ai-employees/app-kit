import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { log, serializeError } from "../log.js";
import { KIT_SCHEMA } from "./kit-schema.js";
import { transactionControl } from "./transaction-control.js";

/**
 * The app's connections, pg-boss's included. Cloud SQL's per-app connection budget is sized for
 * this: every instance holds at most this many.
 */
export const POOL_MAX = 5;

/** @type {pg.Pool | null} */
let pool = null;

/**
 * Has node-postgres read the URL's `sslmode` as PostgreSQL's own clients do. By itself it takes
 * `require` for `verify-full` and refuses Cloud SQL's certificate, which a CA private to the instance
 * signs and which does not name its private IP.
 * @param {string} url
 */
function withLibpqSslMode(url) {
  return /[?&]sslmode=/.test(url) && !/[?&]uselibpqcompat=/.test(url) ? `${url}&uselibpqcompat=true` : url;
}

/**
 * The process's one pool, created on first use from `DATABASE_URL`.
 * @returns {pg.Pool}
 */
export function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const created = new pg.Pool({
    connectionString: withLibpqSslMode(connectionString),
    max: POOL_MAX,
    application_name: process.env.APP_NAME ? `app-${process.env.APP_NAME}` : "app-kit",
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  // An idle connection the server drops emits 'error' on the pool; unheard, it would end the process.
  // pg-pool hangs the whole client on the error, so only its message and code are logged.
  created.on("error", (err) => {
    log.error({ err: { message: err.message, code: /** @type {{ code?: string }} */ (err).code } }, "db.error");
  });
  pool = created;
  return pool;
}

/** Ends the pool; the next use creates a new one. */
export async function closePool() {
  const closing = pool;
  pool = null;
  if (closing) await closing.end();
}

/**
 * The app's database. `db.query` runs one statement on a pooled connection; `db.pool` is the pool
 * itself, for a transaction (`const c = await db.pool.connect()`, and `c.release()` after).
 */
export const db = {
  /**
   * @param {string} text
   * @param {unknown[]} [params]
   */
  query(text, params) {
    return getPool().query(text, params);
  },
  get pool() {
    return getPool();
  },
};

/** Every instance contends for this one lock, so only one at a time migrates or installs pg-boss. */
const SCHEMA_LOCK = "select pg_advisory_lock(hashtextextended('app-kit.migrate', 0))";
const SCHEMA_UNLOCK = "select pg_advisory_unlock(hashtextextended('app-kit.migrate', 0))";

/**
 * Runs `fn` holding the lock every instance takes to change the schema, on a connection of its own.
 * @template T
 * @param {(client: pg.PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withSchemaLock(fn) {
  const client = await getPool().connect();
  let broken = false;
  try {
    await client.query(SCHEMA_LOCK);
    try {
      return await fn(client);
    } finally {
      await client.query(SCHEMA_UNLOCK).catch(() => {
        broken = true;
      });
    }
  } catch (err) {
    // After a failure the connection may still hold a transaction or the lock; it is not reused.
    broken = true;
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * Applies the kit's own tables, then each pending `*.sql` in `dir` in name order, each in its own
 * transaction and recorded in `kit_migrations`, all under an advisory lock. A failing file is
 * rolled back and the promise rejects; the server then exits, and the previous revision keeps
 * serving. A file with a statement that would end that transaction (`BEGIN`, `COMMIT`,
 * `ROLLBACK` and the like) is refused before any of it runs.
 * @param {{ dir?: string }} [options]
 * @returns {Promise<string[]>} the files applied
 */
export async function migrate({ dir = path.join(process.cwd(), "migrations") } = {}) {
  const files = await migrationFiles(dir);
  return withSchemaLock(async (client) => {
    /** @type {string[]} */
    const applied = [];
    await client.query(KIT_SCHEMA);
    const { rows } = await client.query("select name, checksum from kit_migrations");
    const done = new Map(rows.map((r) => [r.name, r.checksum]));
    for (const file of files) {
      const sql = await readFile(path.join(dir, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      if (done.has(file)) {
        if (done.get(file) !== checksum) log.warn({ file }, "migrate.changed");
        continue;
      }
      const control = transactionControl(sql);
      if (control) {
        log.error({ file, statement: control }, "migrate.failed");
        throw new Error(
          `migration ${file} failed: it has a ${control} statement; each migration already runs in a transaction of its own, so leave transaction control out`,
        );
      }
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query("insert into kit_migrations (name, checksum) values ($1, $2)", [file, checksum]);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => {});
        log.error({ file, err }, "migrate.failed");
        // Neither the raw message nor the error as cause: Node prints an uncaught startup error
        // whole, and a data exception's message quotes the value Postgres refused.
        const { message } = /** @type {{ message: string }} */ (serializeError(err));
        throw Object.assign(new Error(`migration ${file} failed: ${message}`), { code: /** @type {{ code?: string }} */ (err).code });
      }
      applied.push(file);
      log.info({ file }, "migrate.applied");
    }
    return applied;
  });
}

/**
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function migrationFiles(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return [];
    throw err;
  }
  return names.filter((n) => n.endsWith(".sql")).sort();
}
