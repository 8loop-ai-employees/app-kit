import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, parseVersion, rangeIsMajor } from "../../src/cli/semver.js";

test("parseVersion reads X.Y.Z with an optional v, and nothing looser", () => {
  assert.deepEqual(parseVersion("v1.2.3"), [1, 2, 3]);
  assert.deepEqual(parseVersion("10.0.12"), [10, 0, 12]);
  for (const bad of ["1.2", "v1", "1.2.3-rc.1", "main", "", "1.2.3.4"]) assert.equal(parseVersion(bad), null, bad);
});

test("compareVersions orders numerically, not as text", () => {
  assert.equal(compareVersions([1, 10, 0], [1, 9, 9]), 1);
  assert.equal(compareVersions([1, 0, 0], [1, 0, 0]), 0);
  assert.equal(compareVersions([0, 9, 9], [1, 0, 0]), -1);
});

test("rangeIsMajor(22) admits ranges inside Node 22", () => {
  for (const r of ["22", "22.x", "22.*", "v22", "^22", "^22.12.0", "~22", "~22.4", ">=22 <23", ">=22.12 <23", ">= 22.0.0 < 23.0.0", ">=22 <=22.99.0", "22.1.0", "=22.3.1", "22.0.0 - 22.20.0", "22.1 - 22.4", ">=22.12 <23 || 22.14.x"]) {
    assert.equal(rangeIsMajor(r, 22), true, r);
  }
});

test("rangeIsMajor(22) refuses ranges that reach outside Node 22, or say nothing", () => {
  for (const r of [">=22", ">=20", ">=20 <23", "^20 || ^22", ">=22 <=23", "<23", "*", "x", "", "23", ">22", "22 - 23", "21.9.0 - 22.4.0", "latest", ">=22 <22", "lts/*", ">22.0.0 <22.0.1", ">22.4.9 <=22.4.9"]) {
    assert.equal(rangeIsMajor(r, 22), false, r);
  }
});

test("rangeIsMajor(22) refuses a range with a prerelease anywhere in it, and reads build metadata as nothing", () => {
  for (const r of [">=22 <23.0.0-rc.2", "22.1.0-rc.1", ">=22.0.0-0 <23", "^22.1.0-beta"]) {
    assert.equal(rangeIsMajor(r, 22), false, r);
  }
  assert.equal(rangeIsMajor(">=22.0.0+build.1 <23", 22), true);
  assert.equal(rangeIsMajor(">22.0.0 <22.0.2", 22), true, "22.0.1 is admitted");
});

test("rangeIsMajor(22) refuses a number with a leading zero, as npm does", () => {
  for (const r of ["022", "022.0.0", ">=22.01 <23", "22.0.01", "^022"]) assert.equal(rangeIsMajor(r, 22), false, r);
  assert.equal(rangeIsMajor("22.0.0", 22), true);
});

test("rangeIsMajor(22) ignores an alternative that admits no release at all", () => {
  for (const r of ["<0 || 22.x", "<0.0.0 || ^22", "22.x || <0"]) assert.equal(rangeIsMajor(r, 22), true, r);
  assert.equal(rangeIsMajor("<0.0.1 || 22.x", 22), false, "0.0.0 is a release");
});
