import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const LOG = new URL("../../src/log.js", import.meta.url).href;

test("a line logged just before the event loop blocks is out, though the process is then killed", () => {
  // As a job whose handler never yields: the watchdog's SIGKILL ends the process with the loop stuck.
  const script = `
    import { log } from ${JSON.stringify(LOG)};
    for (let i = 0; i < 20; i++) log.info({ i }, "line");
    process.kill(process.pid, "SIGKILL");
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, LOG_LEVEL: "info" },
  });
  assert.equal(r.signal, "SIGKILL");
  assert.deepEqual(
    r.stdout.trimEnd().split("\n").map((line) => JSON.parse(line).i),
    Array.from({ length: 20 }, (_, i) => i),
  );
});
