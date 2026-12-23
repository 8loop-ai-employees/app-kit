import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { closePool, db } from "../../src/data/db.js";

const serverUrl = process.env.DATABASE_URL ?? "";

/** @param {string} sslmode */
function connectWith(sslmode) {
  const url = new URL(serverUrl);
  url.searchParams.set("sslmode", sslmode);
  process.env.DATABASE_URL = url.toString();
}

// The server's certificate is signed by no CA Node knows, as Cloud SQL's is.
describe("the TLS DATABASE_URL asks for", () => {
  afterEach(async () => {
    await closePool();
    process.env.DATABASE_URL = serverUrl;
  });

  test("sslmode=require encrypts, and accepts a certificate no known CA signed", async () => {
    connectWith("require");
    const { rows } = await db.query("select ssl from pg_stat_ssl where pid = pg_backend_pid()");
    assert.deepEqual(rows, [{ ssl: true }]);
  });

  test("sslmode=verify-full refuses that certificate", async () => {
    connectWith("verify-full");
    await assert.rejects(db.query("select 1"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  });
});
