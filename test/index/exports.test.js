import assert from "node:assert/strict";
import { test } from "node:test";

import * as kit from "../../src/index.js";

test("the entry point exports what an app builds with", () => {
  for (const name of [
    "createApp",
    "log",
    "db",
    "migrate",
    "jobs",
    "requireUser",
    "requireRole",
    "hooks",
    "signUrl",
    "requireSignedUrl",
    "eightloop",
  ]) {
    assert.ok(kit[name], `${name} is exported`);
  }
});

test("the package's files include the schema the check reads", async () => {
  const { default: pkg } = await import("../../package.json", { with: { type: "json" } });
  assert.ok(pkg.files.includes("schema/"));
});
