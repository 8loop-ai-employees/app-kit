import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, lowestMajor, parseVersion } from "../../src/cli/semver.js";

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

test("lowestMajor reads the lowest major an npm range admits", () => {
  const cases = {
    ">=22.12 <23": 22,
    ">= 24": 24,
    "^24.1.0": 24,
    "~23.4": 23,
    "v22": 22,
    "22 - 24": 22,
    ">22": 23,
    ">22.1": 22,
    ">22.x": 23,
    "> 22.*.*": 23,
    ">22.1.x": 22,
    "~>23.0.0": 23,
    "~> 24": 24,
    "<23": 0,
    "<25 >=24": 24,
    "< 25 >= 24.1": 24,
    "<=26 >23": 24,
    "*": 0,
    "": 0,
    "x": 0,
    ">=24 || ^20": 20,
  };
  for (const [range, major] of Object.entries(cases)) assert.equal(lowestMajor(range), major, range);
  for (const unreadable of ["latest", "lts/*", ">=24 || node"]) assert.equal(lowestMajor(unreadable), null, unreadable);
});
