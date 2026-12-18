import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { assertNotPid1, startWatchdog } from "../../src/jobs/watchdog.js";

const child = fileURLToPath(new URL("./support/watchdog-child.js", import.meta.url));

/**
 * Runs the child and reads its lines once its stdout has closed. `ms` runs from when the child
 * armed the watchdog, so a slow start is not counted against the watchdog.
 * @param {string} mode
 */
function run(mode) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [child, mode], { stdio: ["ignore", "pipe", "inherit"] });
    // A watchdog that never fires leaves the child running; it is killed and the run fails.
    const deadline = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error(`the ${mode} child was still running after 10 s`));
    }, 10_000);
    p.on("close", () => clearTimeout(deadline));
    let out = "";
    let exitedAt = 0;
    p.stdout.on("data", (b) => (out += b));
    p.on("error", reject);
    p.on("exit", () => (exitedAt = Date.now()));
    p.on("close", (code, signal) => {
      const all = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const armed = all.find((l) => l.msg === "child.armed");
      if (!armed) return reject(new Error(`the child never armed the watchdog: ${out}`));
      resolve({ code, signal, lines: all.filter((l) => l !== armed), ms: exitedAt - armed.at });
    });
  });
}

const messageOf = (l) => l.msg;

describe("the watchdog thread", () => {
  test("logs job.failed and kills a process whose handler blocks the event loop past its deadline", async () => {
    const r = /** @type {any} */ (await run("block"));
    assert.equal(r.signal, "SIGKILL", "the SIGTERM handler cannot run, so SIGKILL ends it");
    assert.ok(r.ms < 5_000, `ended after ${r.ms} ms, not the 10 s the handler blocks`);
    assert.deepEqual(r.lines.map(messageOf), ["job.failed", "watchdog.sigterm", "watchdog.sigkill"]);
    const [failed] = r.lines;
    assert.equal(failed.severity, "ERROR");
    assert.equal(failed.job, "q");
    assert.equal(failed.id, "job-1");
    assert.equal(failed.attempt, 0);
    assert.ok("msg" in failed);
  });

  test("leaves a process alone once its job is disarmed, while still guarding the next", async () => {
    const r = /** @type {any} */ (await run("disarm"));
    assert.equal(r.signal, "SIGKILL");
    assert.deepEqual(r.lines.map(messageOf), ["job.failed", "watchdog.sigterm", "watchdog.sigkill"]);
    assert.deepEqual(new Set(r.lines.map((l) => l.id)), new Set(["job-2"]));
  });
});

describe("startWatchdog", () => {
  // The watchdog's worker is unref'd, so nothing else would keep this process waiting on it.
  /** @param {import("node:test").TestContext} t */
  const keepAlive = (t) => {
    const timer = setInterval(() => {}, 1_000);
    t.after(() => clearInterval(timer));
  };

  test("calls onLost when its thread ends other than through stop()", { timeout: 10_000 }, async (t) => {
    keepAlive(t);
    const lost = new Promise((resolve) => {
      startWatchdog({ killDelayMs: 1, onLost: () => resolve("lost"), thread: new URL("./support/exiting-thread.js", import.meta.url) });
    });
    assert.equal(await lost, "lost");
  });

  test("does not call onLost when stopped", async (t) => {
    keepAlive(t);
    let lost = 0;
    const watchdog = startWatchdog({ killDelayMs: 1, onLost: () => lost++ });
    await watchdog.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(lost, 0);
  });
});

describe("assertNotPid1", () => {
  test("refuses to run as PID 1 and allows any other pid", () => {
    assert.throws(() => assertNotPid1(1), /PID 1/);
    assertNotPid1(2);
    assertNotPid1();
  });
});
