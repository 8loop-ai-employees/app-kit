import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { assertNotPid1, startWatchdog } from "../../src/jobs/watchdog.js";

const child = fileURLToPath(new URL("./support/watchdog-child.js", import.meta.url));

/**
 * Runs the child and reads its lines once its stdout has closed. `ms` runs from when the child
 * armed the watchdog, so a slow start is not counted against the watchdog.
 * @param {string} mode
 * @param {(p: import("node:child_process").ChildProcess) => Promise<void>} [onArmed]
 */
function run(mode, onArmed) {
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
    if (onArmed) p.stdout.once("data", () => onArmed(p).catch(reject));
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
    const r = /** @type {any} */ (await run("deadline"));
    assert.equal(r.signal, "SIGKILL", "the SIGTERM handler cannot run, so SIGKILL ends it");
    assert.ok(r.ms < 5_000, `ended after ${r.ms} ms, not the 8 s the handler blocks`);
    assert.deepEqual(r.lines.map(messageOf), ["job.failed", "watchdog.sigterm", "watchdog.sigkill"]);
    const [failed] = r.lines;
    assert.equal(failed.severity, "ERROR");
    assert.equal(failed.job, "q");
    assert.equal(failed.id, "job-1");
    assert.equal(failed.attempt, 0);
    assert.ok("msg" in failed);
  });

  test("logs job.failed for every running job once the event loop has been blocked for blockedMs, long before their deadlines", async () => {
    const r = /** @type {any} */ (await run("block"));
    assert.equal(r.signal, "SIGKILL", "the SIGTERM handler cannot run, so SIGKILL ends it");
    assert.ok(r.ms >= 500 && r.ms < 5_000, `ended after ${r.ms} ms, not the 8 s the handler blocks`);
    assert.deepEqual(r.lines.map(messageOf), ["job.failed", "job.failed", "watchdog.sigterm", "watchdog.sigkill"]);
    const failed = r.lines.slice(0, 2);
    assert.deepEqual(failed.map((l) => l.id), ["job-1", "job-2"]);
    for (const l of failed) {
      assert.equal(l.severity, "ERROR");
      assert.equal(l.job, "q");
      assert.equal(l.attempt, 0);
      assert.match(l.reason, /event loop was blocked/);
      assert.ok(l.blockedMs >= 500, `blockedMs is ${l.blockedMs}`);
      assert.ok(!("signalAt" in l), "no signal had fired");
    }
  });

  test("leaves a process alone whose event loop is blocked for less than blockedMs at a time", async () => {
    const r = /** @type {any} */ (await run("busy"));
    assert.equal(r.code, 0);
    assert.deepEqual(r.lines, []);
  });

  test("logs job.failed for every running job when one's deadline passes while the event loop is blocked", async () => {
    const r = /** @type {any} */ (await run("late"));
    assert.equal(r.signal, "SIGKILL");
    assert.ok(r.ms >= 1_000 && r.ms < 5_000, `ended after ${r.ms} ms, not once blockedMs had passed`);
    assert.deepEqual(r.lines.map(messageOf), ["job.failed", "job.failed", "watchdog.sigterm", "watchdog.sigkill"]);
    const failed = r.lines.slice(0, 2);
    assert.deepEqual(failed.map((l) => l.id), ["job-1", "job-2"]);
    for (const l of failed) assert.ok(l.blockedMs > 0 && l.blockedMs < 5_000, `blockedMs is ${l.blockedMs}`);
    const [other, overdue] = failed;
    assert.match(other.reason, /event loop was blocked/);
    assert.ok(!("signalAt" in other), "its signal had not fired");
    assert.match(overdue.reason, /still running after its signal/);
    assert.ok(overdue.signalAt);
    const { id, signalAt, blockedMs } = r.lines[2];
    assert.deepEqual({ id, signalAt, blockedMs }, { id: "job-2", signalAt: overdue.signalAt, blockedMs: overdue.blockedMs });
  });

  test("leaves a process alone that was paused for longer than blockedMs, with its event loop free", async () => {
    const pause = async (/** @type {import("node:child_process").ChildProcess} */ p) => {
      // Several times: on each resume the watchdog's check may run before the loop's next beat, or after.
      for (let i = 0; i < 5; i++) {
        await sleep(150);
        p.kill("SIGSTOP");
        await sleep(700);
        p.kill("SIGCONT");
      }
      await sleep(150);
      p.kill("SIGINT");
    };
    const r = /** @type {any} */ (await run("paused", pause));
    assert.equal(r.signal, "SIGINT", "it ran until the test ended it, after the last pause");
    assert.deepEqual(r.lines, []);
  });

  test("does not count time the event loop was blocked before a job was armed", async () => {
    const r = /** @type {any} */ (await run("idle"));
    assert.equal(r.code, 0);
    assert.deepEqual(r.lines, []);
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
      startWatchdog({ killDelayMs: 1, blockedMs: 1_000, onLost: () => resolve("lost"), thread: new URL("./support/exiting-thread.js", import.meta.url) });
    });
    assert.equal(await lost, "lost");
  });

  test("does not call onLost when stopped", async (t) => {
    keepAlive(t);
    let lost = 0;
    const watchdog = startWatchdog({ killDelayMs: 1, blockedMs: 1_000, onLost: () => lost++ });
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
