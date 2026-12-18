import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";

import { startDiskUsage } from "../../src/server/disk-usage.js";
import { captureLogger } from "./helpers.js";

const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the /tmp usage record", () => {
  it("logs disk.usage with the percent used at start and then each interval", async () => {
    const { logger, lines } = captureLogger();
    let used = 10;
    const disk = startDiskUsage({
      logger,
      intervalMs: 20,
      statfs: /** @type {any} */ (async () => ({ blocks: 200, bfree: 200 - used, bsize: 4096 })),
    });
    await wait(5);
    used = 170;
    await wait(40);
    disk.stop();
    const records = lines.filter((line) => line.msg === "disk.usage");
    assert.ok(records.length >= 2);
    assert.deepEqual(
      { path: records[0].path, percent: records[0].percent, totalBytes: records[0].totalBytes, severity: records[0].severity },
      { path: "/tmp", percent: 5, totalBytes: 200 * 4096, severity: "INFO" },
    );
    assert.equal(records.at(-1)?.percent, 85);

    const count = records.length;
    await wait(40);
    assert.equal(lines.filter((line) => line.msg === "disk.usage").length, count, "stop() ends the records");
  });

  it("reads a real filesystem", async () => {
    const { logger, lines } = captureLogger();
    const disk = startDiskUsage({ logger, path: os.tmpdir(), intervalMs: 60_000 });
    disk.stop();
    await disk.record();
    const record = lines.find((line) => line.msg === "disk.usage");
    assert.ok(record);
    assert.ok(record.percent >= 0 && record.percent <= 100);
  });

  it("logs a warning, not a crash, when the path cannot be read", async () => {
    const { logger, lines } = captureLogger();
    const disk = startDiskUsage({ logger, path: "/no/such/dir", intervalMs: 60_000 });
    disk.stop();
    await disk.record();
    assert.ok(lines.some((line) => line.msg === "disk.usage.failed" && line.severity === "WARNING"));
  });
});
