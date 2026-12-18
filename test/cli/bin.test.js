import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { readMinVersion } from "../../src/cli/check.js";

const BIN = fileURLToPath(new URL("../../bin/app-kit.js", import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" });

/** @type {string[]} */
const temps = [];
after(() => Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true }))));

/**
 * A copy of a fixture on the shipped MIN_VERSION, which the CLI checks against.
 * @param {string} name
 */
async function atMinimum(name) {
  const dir = await mkdtemp(path.join(tmpdir(), "app-kit-bin-"));
  temps.push(dir);
  await cp(fixture(name), dir, { recursive: true });
  const file = path.join(dir, "package.json");
  const pkg = JSON.parse(await readFile(file, "utf8"));
  pkg.dependencies["@8loop/app-kit"] = `github:8loop-ai-employees/app-kit#v${await readMinVersion()}`;
  await writeFile(file, JSON.stringify(pkg, null, 2));
  return dir;
}

test("app-kit check exits 0 with one OK line on a passing app", async () => {
  const r = run("check", await atMinimum("ok"));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trimEnd().split("\n").length, 1);
  assert.match(r.stdout, /^app-kit check: OK/);
});

test("app-kit check exits 1 with one line per failure", async () => {
  const r = run("check", await atMinimum("no-create-app"));
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.deepEqual(
    r.stderr.trimEnd().split("\n").map((l) => l.split(": ").slice(0, 2).join(": ")),
    ["server/index.mjs: create-app", "server/index.mjs:4: create-app", "app-kit check: 2 failures"],
  );
});

test("an unknown command prints the usage and exits 2", () => {
  const r = run("deploy");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command deploy/);
  assert.match(r.stderr, /check \[dir\]/);
  assert.equal(run().status, 2);
  assert.equal(run("--help").status, 0);
  for (const inherited of ["toString", "constructor", "__proto__"]) {
    const other = run(inherited);
    assert.equal(other.status, 2, inherited);
    assert.match(other.stderr, new RegExp(`unknown command ${inherited}`));
  }
});

test("a directory that does not exist fails with exit 1", () => {
  const r = run("check", fixture("does-not-exist"));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^app-kit check: ENOENT/);
});
