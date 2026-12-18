import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { makeApp } from "./helpers.js";

const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise and the function that resolves it, for a handler to say it has been entered. */
const signal = () => {
  /** @type {() => void} */
  let fire = () => {};
  const promise = new Promise((resolve) => (fire = () => resolve(undefined)));
  return { promise, fire };
};

/** Resolves once `exit` has been called. */
const exited = async (/** @type {number[]} */ exits) => {
  const deadline = Date.now() + 15_000;
  while (exits.length === 0) {
    assert.ok(Date.now() < deadline, "shutdown never called exit");
    await wait(5);
  }
  return exits[0];
};

describe("SIGTERM", () => {
  it("stops accepting, finishes in-flight requests, then runs the shutdown hooks and exits", async () => {
    /** @type {string[]} */
    const order = [];
    let release = () => {};
    const kit = makeApp({
      deps: {
        drainJobs: async () => {
          order.push("drainJobs");
        },
        closePool: async () => {
          order.push("closePool");
        },
      },
    });
    const entered = signal();
    kit.app.get("/api/slow", async (req, res) => {
      entered.fire();
      await new Promise((resolve) => {
        release = () => resolve(undefined);
      });
      order.push("request finished");
      res.json({ done: true });
    });
    kit.onShutdown(() => {
      order.push("hook 1");
    });
    kit.onShutdown(async () => {
      await wait(5);
      order.push("hook 2");
    });

    const server = await kit.start({ port: 0, host: "127.0.0.1" });
    const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
    const url = `http://127.0.0.1:${port}`;

    const inFlight = fetch(`${url}/api/slow`);
    await entered.promise;
    kit.signals.emit("SIGTERM");
    await wait(20);

    await assert.rejects(fetch(`${url}/health`, { headers: { Connection: "close" } }), "no new connection is accepted");
    assert.ok(!order.includes("hook 1"), "the hooks wait for the request");

    release();
    const response = await inFlight;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { done: true });

    assert.equal(await exited(kit.exits), 0);
    assert.deepEqual(order, ["drainJobs", "request finished", "hook 1", "hook 2", "closePool"]);
    assert.ok(kit.lines.some((line) => line.msg === "server.stopped"));
  });

  it("drains the jobs while a request that waits on them, the platform tick, is in flight", async () => {
    let jobsDone = () => {};
    const jobsFinished = new Promise((resolve) => {
      jobsDone = () => resolve(undefined);
    });
    const kit = makeApp({
      deps: {
        drainJobs: async () => {
          await wait(10);
          jobsDone();
        },
      },
    });
    const entered = signal();
    kit.app.post("/api/tick-like", async (req, res) => {
      entered.fire();
      await jobsFinished;
      res.status(200).end();
    });
    const server = await kit.start({ port: 0, host: "127.0.0.1" });
    const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());

    const tick = fetch(`http://127.0.0.1:${port}/api/tick-like`, { method: "POST" });
    await entered.promise;
    kit.signals.emit("SIGTERM");
    assert.equal((await tick).status, 200);
    assert.equal(await exited(kit.exits), 0);
  });

  it("cuts off a request that outlives the budget, still runs the hooks, and exits before SIGKILL", async () => {
    const kit = makeApp({ shutdownBudget: { requestsMs: 100, totalMs: 1_000 } });
    const entered = signal();
    kit.app.get("/api/forever", () => entered.fire());
    const server = await kit.start({ port: 0, host: "127.0.0.1" });
    const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());

    const stuck = fetch(`http://127.0.0.1:${port}/api/forever`).catch((error) => error);
    await entered.promise;
    const started = performance.now();
    kit.signals.emit("SIGTERM");
    assert.equal(await exited(kit.exits), 1);
    assert.ok(performance.now() - started < 1_000);
    assert.ok(kit.calls.includes("closePool"));
    assert.ok((await stuck) instanceof Error);
    assert.ok(kit.lines.some((line) => line.msg === "server.requests_cut_off"));
  });

  it("runs the remaining hooks and closes the pool when a hook throws", async () => {
    /** @type {string[]} */
    const order = [];
    const kit = makeApp();
    kit.onShutdown(() => {
      throw new Error("hook failed");
    });
    kit.onShutdown(() => {
      order.push("second hook");
    });
    await kit.start({ port: 0, host: "127.0.0.1" });
    kit.signals.emit("SIGTERM");
    assert.equal(await exited(kit.exits), 1);
    assert.deepEqual(order, ["second hook"]);
    assert.ok(kit.calls.includes("closePool"));
  });

  it("drains once however many signals arrive", async () => {
    const kit = makeApp();
    await kit.start({ port: 0, host: "127.0.0.1" });
    kit.signals.emit("SIGTERM");
    kit.signals.emit("SIGINT");
    await exited(kit.exits);
    await wait(20);
    assert.equal(kit.exits.length, 1);
    assert.equal(kit.calls.filter((call) => call === "drainJobs").length, 1);
  });

  it("refuses a hook that is not a function", () => {
    const kit = makeApp();
    assert.throws(() => kit.onShutdown(/** @type {any} */ ("not a function")), TypeError);
  });
});
