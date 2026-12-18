import { randomBytes } from "node:crypto";
import pg from "pg";

/**
 * A new, empty database on the server `DATABASE_URL` names, dropped by `drop()`.
 * @param {string} prefix
 */
export async function freshDatabase(prefix) {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) throw new Error("DATABASE_URL is not set");
  const name = `${prefix}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } catch (err) {
    await admin.end();
    throw err;
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    name,
    url: url.toString(),
    adminUrl,
    admin,
    async drop() {
      try {
        // Lets connections the test closed finish closing, so the forced drop interrupts none.
        for (let i = 0; i < 60; i++) {
          const { rows } = await admin.query("select count(*)::int as n from pg_stat_activity where datname = $1", [name]);
          if (rows[0].n === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await admin.query(`drop database if exists ${name} with (force)`);
      } finally {
        await admin.end();
      }
    },
  };
}
