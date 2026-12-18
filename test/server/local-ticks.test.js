import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { startLocalTicks } from "../../src/server/local-ticks.js";
import { captureLogger, makeApp } from "./helpers.js";

const until = async (/** @type {() => boolean} */ done) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), "timed out");
};

describe("startLocalTicks", () => {
  it("runs the next tick a pause after the last one returns", async () => {
    const { logger } = captureLogger();
    let ticks = 0;
    const loop = startLocalTicks({ runTick: async () => ({ status: 200, counts: ++ticks }), logger, pauseMs: 1 });
    await until(() => ticks >= 3);
    loop.stop();
    const seen = ticks;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(ticks <= seen + 1);
  });

  it("stops once the runtime refuses a tick while draining", async () => {
    const { logger } = captureLogger();
    let ticks = 0;
    const loop = startLocalTicks({ runTick: async () => ({ status: ++ticks === 2 ? 503 : 200 }), logger, pauseMs: 1 });
    await until(() => ticks === 2);
    await loop.idle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(ticks, 2);
  });

  it("logs a tick that throws and goes on", async () => {
    const { logger, lines } = captureLogger();
    let ticks = 0;
    const loop = startLocalTicks({
      runTick: async () => {
        if (++ticks === 1) throw new Error("boom");
        return { status: 200 };
      },
      logger,
      pauseMs: 1,
    });
    await until(() => ticks >= 2);
    loop.stop();
    assert.ok(lines.some((line) => line.msg === "tick.failed"));
  });
});

/**
 * Stops the kit as SIGTERM does, so its timers stop with the test, unless the test already did.
 * @param {ReturnType<typeof makeApp>} kit
 * @param {import("node:http").Server} server
 */
const stop = async (kit, server) => {
  if (kit.exits.length === 0) {
    kit.signals.emit("SIGTERM");
    await until(() => kit.exits.length === 1);
  }
  server.close();
};

describe("createApp's local ticks", () => {
  it("runs ticks under APP_ENV=development, and stops them on SIGTERM", async () => {
    const kit = makeApp({ appEnv: "development", localTicks: { pauseMs: 1 } });
    const server = await kit.start({ port: 0 });
    try {
      await until(() => kit.calls.filter((call) => call === "runTick").length >= 2);
      kit.signals.emit("SIGTERM");
      await until(() => kit.exits.length === 1);
      const after = kit.calls.filter((call) => call === "runTick").length;
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(kit.calls.filter((call) => call === "runTick").length, after);
    } finally {
      await stop(kit, server);
    }
  });

  it("lets the running local tick end before SIGTERM closes the pool", async () => {
    /** @type {string[]} */
    const order = [];
    let release = () => {};
    let entered = false;
    const kit = makeApp({
      appEnv: "development",
      localTicks: { pauseMs: 60_000 },
      deps: {
        runTick: () => {
          entered = true;
          return new Promise((resolve) => {
            release = () => {
              order.push("tick");
              resolve({ status: 503 });
            };
          });
        },
        closePool: async () => void order.push("closePool"),
      },
    });
    const server = await kit.start({ port: 0 });
    try {
      await until(() => entered);
      kit.signals.emit("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(order, []);
      release();
      await until(() => kit.exits.length === 1);
      assert.deepEqual(order, ["tick", "closePool"]);
    } finally {
      release();
      await stop(kit, server);
    }
  });

  it("runs none in any other env: there the platform sends them", async () => {
    const kit = makeApp({ appEnv: "production", localTicks: { pauseMs: 1 } });
    const server = await kit.start({ port: 0 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.ok(!kit.calls.includes("runTick"));
    } finally {
      await stop(kit, server);
    }
  });
});
