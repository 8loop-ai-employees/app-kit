import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { createApp } from "../../src/server/create-app.js";
import { CLIENT_ID, ISSUER, SESSION_SECRET, TENANT_ID, listen, makeApp, startOnFreePort } from "./helpers.js";

describe("createApp", () => {
  /** @type {ReturnType<typeof makeApp>} */
  let kit;
  /** @type {Awaited<ReturnType<typeof startOnFreePort>>} */
  let served;
  let distDir = "";

  before(async () => {
    distDir = await mkdtemp(path.join(os.tmpdir(), "kit-dist-"));
    await mkdir(path.join(distDir, "assets"));
    await writeFile(path.join(distDir, "index.html"), "<!doctype html><title>spa</title>");
    await writeFile(path.join(distDir, "assets", "app-1234.js"), "console.log('spa')");

    kit = makeApp({ distDir });
    kit.app.get("/api/items/:id", (req, res) => {
      // @ts-ignore the kit's request logger adds `log`
      req.log.info({ authorization: "Bearer x", email: "a@b.c", password: "p", token: "t", cookie: "c", secret: "s", nested: { secret: "s" } }, "app.line");
      res.json({ id: req.params.id });
    });
    kit.app.post("/api/echo", (req, res) => res.json({ size: JSON.stringify(req.body).length }));
    kit.app.get("/api/slow", (req, res) => setTimeout(() => res.send("done"), 60));
    kit.app.get("/api/hang", () => {});
    kit.app.get("/api/big", (req, res) => res.json({ text: "x".repeat(5000) }));
    kit.app.get("/api/audio", (req, res) => res.type("audio/mpeg").send(Buffer.alloc(5000, 1)));
    kit.app.get("/api/boom", () => {
      throw new Error("kaboom");
    });
    kit.app.get("/api/duplicate", () => {
      throw Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
        code: "23505",
        constraint: "users_email_key",
        table: "users",
        detail: "Key (email)=(asha@example.com) already exists.",
        where: "row of asha@example.com",
      });
    });
    kit.app.get("/api/partial", (req, res, next) => {
      res.write("partial");
      next(Object.assign(new Error('invalid input syntax for type integer: "asha@example.com"'), { code: "22P02" }));
    });
    kit.app.get("/api/bad-input", () => {
      throw Object.assign(new Error('invalid input syntax for type integer: "asha@example.com"'), { code: "22P02" });
    });
    served = await startOnFreePort(kit);
  });

  after(async () => {
    try {
      if (served) {
        // The kit's own shutdown, so the disk sampler it started stops with it.
        kit.signals.emit("SIGTERM");
        for (let i = 0; i < 500 && kit.exits.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        await served.close();
      }
    } finally {
      await rm(distDir, { recursive: true, force: true });
    }
  });

  it("starts by refusing PID 1, then migrates, then starts the job runner", () => {
    assert.deepEqual(kit.calls.slice(0, 3), ["assertNotPid1", "migrate", "startJobs"]);
  });

  it("serves /health with 200 and nothing else, and writes no request line for it", async () => {
    const before = kit.lines.length;
    const response = await fetch(`${served.url}/health`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
    assert.equal(kit.lines.slice(before).filter((line) => line.msg === "request").length, 0);
  });

  it("logs one request line with method, path without the query, route, status and duration, and never the address", async () => {
    const before = kit.lines.length;
    const response = await fetch(`${served.url}/api/items/5?token=qtokenq&sig=qsigq`);
    assert.equal(response.status, 200);
    await response.json();
    await new Promise((resolve) => setImmediate(resolve));
    const lines = kit.lines.slice(before).filter((line) => line.msg === "request");
    assert.equal(lines.length, 1);
    const [line] = lines;
    assert.deepEqual(line.req, {
      id: response.headers.get("x-request-id"),
      method: "GET",
      path: "/api/items/5",
      route: "/api/items/:id",
    });
    assert.equal(line.status, 200);
    assert.equal(typeof line.responseTime, "number");
    assert.ok(line.responseTime >= 0);
    assert.equal(line.severity, "INFO");
    for (const field of ["requestId", "durationMs", "method", "path", "route"]) assert.equal(line[field], undefined, field);
    const text = JSON.stringify(line);
    assert.ok(!text.includes("127.0.0.1"), "the client's address is never logged");
    assert.ok(!text.includes("qtokenq") && !text.includes("qsigq"), "the query string is never logged");
  });

  it("takes the request id from Google's trace header", async () => {
    const trace = "105445aa7843bc8bf206b12000100000";
    const response = await fetch(`${served.url}/api/items/1`, { headers: { "X-Cloud-Trace-Context": `${trace}/1;o=1` } });
    assert.equal(response.headers.get("x-request-id"), trace);
  });

  it("redacts sensitive fields in what the app logs for a request, and maps the level to severity", async () => {
    const before = kit.lines.length;
    await (await fetch(`${served.url}/api/items/2`)).json();
    const line = kit.lines.slice(before).find((entry) => entry.msg === "app.line");
    assert.ok(line);
    for (const field of ["authorization", "email", "password", "token", "cookie", "secret"]) assert.equal(line[field], "[redacted]");
    assert.equal(line.nested.secret, "[redacted]");
    assert.equal(line.severity, "INFO");
    assert.deepEqual(Object.keys(line.req), ["id"]);
    assert.match(line.req.id, /^[0-9a-f-]{32,36}$/);
    assert.equal(line.requestId, undefined);
    const request = kit.lines.slice(before).find((entry) => entry.msg === "request");
    assert.equal(request.req.id, line.req.id, "the app's line and the request line share req.id");
  });

  it("logs a request with no matched route without a route, and a slow one with its responseTime", async () => {
    const before = kit.lines.length;
    await (await fetch(`${served.url}/api/slow`)).text();
    await (await fetch(`${served.url}/api/no-such?x=1`)).text();
    await new Promise((resolve) => setImmediate(resolve));
    const [slow, missing] = kit.lines.slice(before).filter((line) => line.msg === "request");
    assert.ok(slow.responseTime >= 50, String(slow.responseTime));
    assert.deepEqual(Object.keys(missing.req).sort(), ["id", "method", "path"]);
    assert.equal(missing.req.path, "/api/no-such");
    assert.equal(missing.status, 404);
  });

  it("logs a request the client abandoned before the headers as aborted, with no status", async () => {
    const before = kit.lines.length;
    const gone = new AbortController();
    const pending = fetch(`${served.url}/api/hang`, { signal: gone.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    gone.abort();
    await assert.rejects(pending);
    let line;
    for (let i = 0; i < 200 && !line; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      line = kit.lines.slice(before).find((entry) => entry.msg === "request" && entry.req.path === "/api/hang");
    }
    assert.ok(line);
    assert.equal(line.aborted, true);
    assert.equal("status" in line, false);
  });

  it("lets only the issuer's origin frame the app", async () => {
    for (const target of ["/api/items/1", "/", "/no-such-api"]) {
      const response = await fetch(`${served.url}${target}`);
      assert.equal(response.headers.get("content-security-policy"), `frame-ancestors ${ISSUER}`);
    }
  });

  it("caps request bodies at 1 MB, declared or chunked", async () => {
    const small = JSON.stringify({ text: "x".repeat(900 * 1024) });
    const ok = await fetch(`${served.url}/api/echo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: small });
    assert.equal(ok.status, 200);

    const big = JSON.stringify({ text: "x".repeat(1024 * 1024) });
    const declared = await fetch(`${served.url}/api/echo`, { method: "POST", headers: { "Content-Type": "application/json" }, body: big });
    assert.equal(declared.status, 413);
    assert.deepEqual(await declared.json(), { error: "payload_too_large" });

    const chunked = await fetch(`${served.url}/api/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: new Blob([big]).stream(),
      duplex: "half",
    });
    assert.equal(chunked.status, 413);
  });

  it("compresses JSON but never media or a range request", async () => {
    const json = await fetch(`${served.url}/api/big`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(json.headers.get("content-encoding"), "gzip");
    await json.arrayBuffer();

    const audio = await fetch(`${served.url}/api/audio`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(audio.headers.get("content-encoding"), null);
    await audio.arrayBuffer();

    const ranged = await fetch(`${served.url}/api/big`, { headers: { "Accept-Encoding": "gzip", Range: "bytes=0-10" } });
    assert.equal(ranged.headers.get("content-encoding"), null);
    await ranged.arrayBuffer();
  });

  it("serves the SPA after the app's routes, with index.html for its own routes", async () => {
    const root = await fetch(`${served.url}/`, { headers: { Accept: "text/html" } });
    assert.equal(root.status, 200);
    assert.match(await root.text(), /<title>spa<\/title>/);
    assert.equal(root.headers.get("cache-control"), "no-cache");

    const deep = await fetch(`${served.url}/reports/2026?tab=1`, { headers: { Accept: "text/html" } });
    assert.match(await deep.text(), /<title>spa<\/title>/);

    const asset = await fetch(`${served.url}/assets/app-1234.js`);
    assert.equal(asset.status, 200);
    assert.match(String(asset.headers.get("cache-control")), /immutable/);
    await asset.text();

    const gone = await fetch(`${served.url}/assets/app-0000.js`, { headers: { Accept: "*/*" } });
    assert.equal(gone.status, 404, "a chunk a deploy removed is a 404, never index.html");
    assert.doesNotMatch(await gone.text(), /<title>spa<\/title>/);

    const route = await fetch(`${served.url}/api/items/9`, { headers: { Accept: "text/html" } });
    assert.deepEqual(await route.json(), { id: "9" });

    const healthcare = await fetch(`${served.url}/healthcare`, { headers: { Accept: "text/html" } });
    assert.match(await healthcare.text(), /<title>spa<\/title>/, "only /health itself is the server's");
    for (const reserved of ["/API/nothing", "/Assets/app-0000.js", "/HEALTH"]) {
      const response = await fetch(`${served.url}${reserved}`, { headers: { Accept: "text/html" } });
      assert.doesNotMatch(await response.text(), /<title>spa<\/title>/, reserved);
    }
  });

  it("answers JSON 404 for an unknown API path, even to a browser", async () => {
    const response = await fetch(`${served.url}/api/nothing`, { headers: { Accept: "text/html" } });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "not_found" });
  });

  it("answers a thrown error with a JSON 500 and no stack, and logs it at ERROR", async () => {
    const before = kit.lines.length;
    const response = await fetch(`${served.url}/api/boom`);
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), { error: "internal_error" });
    assert.ok(!text.includes("kaboom"));
    const failed = kit.lines.slice(before).find((line) => line.msg === "request.failed");
    assert.equal(failed?.severity, "ERROR");
  });

  it("logs a thrown database error's type, message, code and constraint, never the values in its detail", async () => {
    const before = kit.lines.length;
    assert.equal((await fetch(`${served.url}/api/duplicate`)).status, 500);
    const failed = kit.lines.slice(before).find((line) => line.msg === "request.failed");
    assert.ok(failed);
    assert.deepEqual(Object.keys(failed.err).sort(), ["code", "constraint", "message", "stack", "table", "type"]);
    assert.equal(failed.err.code, "23505");
    assert.equal(failed.err.constraint, "users_email_key");
    assert.ok(!JSON.stringify(failed).includes("asha@example.com"));
  });

  it("logs a data exception without its message, which quotes the value Postgres refused", async () => {
    const before = kit.lines.length;
    assert.equal((await fetch(`${served.url}/api/bad-input`)).status, 500);
    const failed = kit.lines.slice(before).find((line) => line.msg === "request.failed");
    assert.ok(failed);
    assert.equal(failed.err.code, "22P02");
    assert.match(failed.err.message, /22P02/);
    assert.equal(failed.err.stack, undefined);
    assert.ok(!JSON.stringify(failed).includes("asha@example.com"));
  });

  it("ends a response that fails after its headers, printing nothing beyond the kit's log line", async (t) => {
    const printed = t.mock.method(console, "error", () => {});
    const before = kit.lines.length;
    await assert.rejects(fetch(`${served.url}/api/partial`).then((response) => response.text()));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(printed.mock.callCount(), 0);
    const failed = kit.lines.slice(before).find((line) => line.msg === "request.failed");
    assert.equal(failed?.err.code, "22P02");
    assert.ok(!JSON.stringify(kit.lines.slice(before)).includes("asha@example.com"));
  });

  it("mounts the platform tick route", async () => {
    const response = await fetch(`${served.url}/_platform/tick`, { method: "POST" });
    assert.equal(response.status, 401);
  });

  it("refuses an unauthenticated tick with 401 before reading its body", async () => {
    const response = await fetch(`${served.url}/_platform/tick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    assert.equal(response.status, 401);
  });

  it("logs a disk.usage record for /tmp when it starts", () => {
    const record = kit.lines.find((line) => line.msg === "disk.usage");
    assert.ok(record);
    assert.equal(record.path, "/tmp");
    assert.equal(record.percent, 25);
  });

  it("tells the browser which issuer and client to sign in with", async () => {
    const response = await fetch(`${served.url}/auth/config`);
    const body = await response.json();
    assert.equal(body.issuer, ISSUER);
    assert.equal(body.clientId, CLIENT_ID);
    assert.equal(body.tenantId, TENANT_ID);
    assert.equal(body.scope, "openid profile email roles");
    assert.match(body.redirectUri, /\/callback$/);
  });

  it("starts once however often start() is called", async () => {
    const again = await kit.start({ port: 0 });
    assert.equal(again, served.server);
    assert.equal(kit.calls.filter((call) => call === "migrate").length, 1);
  });
});

describe("createApp's start", () => {
  it("does not listen when a migration fails", async () => {
    const kit = makeApp({
      deps: {
        migrate: async () => {
          throw new Error("0002_bad.sql failed");
        },
      },
    });
    await assert.rejects(kit.start({ port: 0 }), /0002_bad\.sql/);
    assert.ok(!kit.calls.includes("startJobs"));
  });

  it("does not start as PID 1", async () => {
    const kit = makeApp({
      deps: {
        assertNotPid1: () => {
          throw new Error("refusing to run as PID 1");
        },
      },
    });
    await assert.rejects(kit.start({ port: 0 }), /PID 1/);
    assert.ok(!kit.calls.includes("migrate"));
  });

  it("stops the job runner and closes the pool when the port is taken", async (t) => {
    const taken = await listen(http.createServer());
    t.after(() => taken.close());
    const kit = makeApp();
    await assert.rejects(kit.start({ port: Number(new URL(taken.url).port), host: "127.0.0.1" }), /EADDRINUSE/);
    assert.deepEqual(kit.calls, ["assertNotPid1", "migrate", "startJobs", "drainJobs", "closePool"]);
  });
});

describe("createApp's tick route", () => {
  it("takes its audience from the public URL createApp was given, over PUBLIC_URL", (t) => {
    const saved = process.env.PUBLIC_URL;
    process.env.PUBLIC_URL = "https://other.example";
    t.after(() => {
      if (saved === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = saved;
    });
    /** @type {any} */
    let given = null;
    makeApp({ publicUrl: "https://notes.apps.example/", deps: { mountTick: (_app, options) => (given = options) } });
    assert.deepEqual(given, { audience: "https://notes.apps.example/_platform/tick" });
  });
});

describe("createApp's configuration", () => {
  const base = { issuer: ISSUER, clientId: CLIENT_ID, tenantId: TENANT_ID, sessionSecret: SESSION_SECRET };
  const noDeps = { deps: { mountTick: () => {}, query: async () => ({ rowCount: 1 }) } };

  it("names every missing value", () => {
    const saved = { ...process.env };
    for (const name of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "TENANT_ID", "SESSION_SECRET"]) delete process.env[name];
    try {
      assert.throws(() => createApp(noDeps), /OIDC_ISSUER, OIDC_CLIENT_ID, TENANT_ID, SESSION_SECRET/);
    } finally {
      Object.assign(process.env, saved);
    }
  });

  it("refuses a plain-http issuer outside APP_ENV=development", () => {
    assert.throws(() => createApp({ ...base, ...noDeps, issuer: "http://127.0.0.1:9999", appEnv: "production" }), /https/);
    const saved = process.env.APP_ENV;
    delete process.env.APP_ENV;
    try {
      assert.throws(() => createApp({ ...base, ...noDeps, issuer: "http://127.0.0.1:9999" }), /https/);
    } finally {
      if (saved !== undefined) process.env.APP_ENV = saved;
    }
    assert.doesNotThrow(() => createApp({ ...base, ...noDeps, issuer: "http://127.0.0.1:9999", appEnv: "development" }));
  });

  it("refuses a short SESSION_SECRET", () => {
    assert.throws(() => createApp({ ...base, ...noDeps, sessionSecret: "short" }), /SESSION_SECRET/);
  });

  it("reads the platform's env", () => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      OIDC_ISSUER: "https://beta.8loop.ai/",
      OIDC_CLIENT_ID: "client-b",
      TENANT_ID: "9",
      SESSION_SECRET: SESSION_SECRET,
      PUBLIC_URL: "https://reports.apps.in.8loop.org",
    });
    try {
      const { app } = createApp(noDeps);
      assert.ok(app);
    } finally {
      for (const name of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "TENANT_ID", "SESSION_SECRET", "PUBLIC_URL"]) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });
});
