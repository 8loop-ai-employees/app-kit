import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { command, whyNotReleased } from "../../deploy/github.mjs";
import { Releases, ROLLOUT_MS, TAKE_UP_MS, waitForOutcome, writeRelease } from "../../deploy/release.mjs";

const RELEASE_SCRIPT = fileURLToPath(new URL("../../deploy/release.mjs", import.meta.url));
const OURS = "a".repeat(40);
const NEWER = "b".repeat(40);
const RELEASE = { digest: `sha256:${"d".repeat(64)}`, env: {}, secrets: [], kit_version: "1.0.0", commit: OURS };
const RELEASE_NAME = "releases/loan-desk/release.json";
const STATUS_NAME = "status/loan-desk/status.json";
const START = Date.parse("2026-12-18T10:00:00Z");

/** Cloud Storage holding release.json and status.json, with answers a test can put in the way. */
class FakeStorage {
  objects = new Map();
  generation = 100;
  /** @type {Array<(url: URL, init: RequestInit) => Response | Error | void>} */
  next = [];
  /** @type {Array<{ ifGeneration: string | null, body: any }>} */
  writes = [];
  auth = new Set();

  put(name, value) {
    this.objects.set(name, { text: JSON.stringify(value), generation: String(++this.generation) });
    return String(this.generation);
  }

  fetch = async (input, init = {}) => {
    const url = new URL(input);
    this.auth.add(/** @type {Record<string, string>} */ (init.headers).authorization);
    const planned = this.next.shift()?.(url, init);
    if (planned instanceof Error) throw planned;
    if (planned) return planned;
    if (init.method === "POST") {
      assert.equal(url.pathname, "/upload/storage/v1/b/8loop-apps-in-releases/o");
      const name = /** @type {string} */ (url.searchParams.get("name"));
      const ifGeneration = url.searchParams.get("ifGenerationMatch");
      this.writes.push({ ifGeneration, body: JSON.parse(/** @type {string} */ (init.body)) });
      if ((this.objects.get(name)?.generation ?? "0") !== ifGeneration) return new Response("", { status: 412 });
      return Response.json({ generation: this.put(name, JSON.parse(/** @type {string} */ (init.body))) });
    }
    assert.ok(url.pathname.startsWith("/storage/v1/b/8loop-apps-in-releases/o/"));
    assert.equal(url.searchParams.get("alt"), "media");
    const object = this.objects.get(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""));
    // As Cloud Storage answers an account that may not list the bucket.
    if (!object) return new Response("", { status: 403 });
    return new Response(object.text, { headers: { "x-goog-generation": object.generation } });
  };
}

function setup() {
  const storage = new FakeStorage();
  const releases = new Releases({ bucket: "8loop-apps-in-releases", app: "loan-desk", token: "t", fetch: storage.fetch });
  return { storage, releases };
}

/** @param {(released: string | undefined) => Promise<string | null>} [whyNot] */
const write = (releases, whyNot = async () => null) => writeRelease({ releases, release: RELEASE, whyNot, sleep: async () => {} });

/**
 * Waits on generation `generation`, with a clock the sleeps move; `at(minutes)` runs before the first
 * poll at or past each minute named.
 */
async function wait(releases, generation, at = {}) {
  let now = START;
  const due = Object.entries(at).map(([minute, run]) => ({ when: START + Number(minute) * 60_000, run }));
  const fire = () => {
    while (due.length && due[0].when <= now) due.shift()?.run();
  };
  fire();
  const result = await waitForOutcome({
    releases,
    generation,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      fire();
    },
    log: () => {},
  });
  return { ...result, minutes: (now - START) / 60_000 };
}

const outcomes = (...list) => ({ outcomes: list });
const iso = (minutes) => new Date(START + minutes * 60_000).toISOString();

test("the first release is written only if there is none, the next only over the one read", async () => {
  const { storage, releases } = setup();
  const first = await write(releases);
  assert.deepEqual(first, { generation: "101" });
  assert.deepEqual(await write(releases), { generation: "102" });
  assert.deepEqual(storage.writes, [
    { ifGeneration: "0", body: RELEASE },
    { ifGeneration: "101", body: RELEASE },
  ]);
  assert.deepEqual([...storage.auth], ["Bearer t"]);
});

test("a release is not written when there is a reason not to, whether or not one is there already", async () => {
  const { storage, releases } = setup();
  const whyNot = async (released) => `not over ${released}`;
  assert.deepEqual(await write(releases, whyNot), { notReleased: "not over undefined" });
  storage.put(RELEASE_NAME, { ...RELEASE, commit: NEWER });
  assert.deepEqual(await write(releases, whyNot), { notReleased: `not over ${NEWER}` });
  assert.equal(storage.writes.length, 0);
});

test("a newer release that lands between the read and the write is judged before writing again", async () => {
  const { storage, releases } = setup();
  const looked = [];
  storage.next = [() => undefined, () => void storage.put(RELEASE_NAME, { ...RELEASE, commit: NEWER })];
  const result = await write(releases, async (released) => {
    looked.push(released);
    return released === NEWER ? "superseded" : null;
  });
  assert.deepEqual(result, { notReleased: "superseded" });
  assert.deepEqual(looked, [undefined, NEWER]);
  assert.equal(JSON.parse(storage.objects.get(RELEASE_NAME).text).commit, NEWER);
});

test("a write whose answer was lost is found, not written twice", async () => {
  const { storage, releases } = setup();
  storage.next = [
    () => undefined,
    () => {
      storage.put(RELEASE_NAME, RELEASE);
      return new Error("socket hang up");
    },
  ];
  assert.deepEqual(await write(releases), { generation: "101" });
  assert.equal(storage.writes.length, 0);
});

test("a write that lands after the next try has read is still found, not written twice", async () => {
  const { storage, releases } = setup();
  const before = storage.put(RELEASE_NAME, { ...RELEASE, commit: NEWER });
  storage.next = [
    () => undefined,
    () => new Error("timed out"),
    () => undefined,
    // The first write lands now, so this one's generation no longer matches.
    () => void storage.put(RELEASE_NAME, RELEASE),
  ];
  assert.deepEqual(await write(releases), { generation: "102" });
  assert.deepEqual(storage.writes, [{ ifGeneration: before, body: RELEASE }]);
});

test("a transient answer is tried again, a refusal is not", async () => {
  const { storage, releases } = setup();
  storage.next = [() => new Response("", { status: 503 }), () => new Response("", { status: 429 })];
  assert.deepEqual(await write(releases), { generation: "101" });
  const refused = setup();
  refused.storage.next = [() => undefined, () => new Response("", { status: 403 })];
  await assert.rejects(write(refused.releases), /writing releases\/loan-desk\/release\.json: Cloud Storage answered 403/);
  const down = setup();
  down.storage.next = Array.from({ length: 9 }, () => () => new Response("", { status: 503 }));
  await assert.rejects(write(down.releases), /answered 503/);
});

test("COMPLETED passes, and FAILED fails with the deployer's reason", async () => {
  const { storage, releases } = setup();
  const generation = storage.put(RELEASE_NAME, RELEASE);
  const done = await wait(releases, generation, {
    1: () => storage.put(STATUS_NAME, outcomes({ generation, state: "IN_PROGRESS", started: iso(1) })),
    3: () => storage.put(STATUS_NAME, outcomes({ generation: "7", state: "FAILED", reason: "old" }, { generation, state: "COMPLETED" })),
  });
  assert.deepEqual(done, { ok: true, message: "deployed", minutes: 3 });

  const reason = "the release names secrets missing from apps-in-secrets-8loop: loan-desk--VENDOR_API_KEY";
  storage.put(STATUS_NAME, outcomes({ generation, state: "FAILED", reason }));
  const failed = await wait(releases, generation);
  assert.equal(failed.ok, false);
  assert.match(failed.message, /missing from apps-in-secrets-8loop: loan-desk--VENDOR_API_KEY\. The previous version keeps serving\./);
});

test("a superseded release passes and names the release in its place, without saying that one deployed, whether or not the deployer took it up", async () => {
  const { storage, releases } = setup();
  const generation = storage.put(RELEASE_NAME, RELEASE);
  storage.put(RELEASE_NAME, { ...RELEASE, commit: NEWER });
  const expected = { ok: true, message: `superseded: commit ${NEWER} was released in its place, and its own run reports whether it deployed`, minutes: 0 };
  storage.put(STATUS_NAME, outcomes({ generation: "7", state: "COMPLETED" }));
  assert.deepEqual(await wait(releases, generation), expected);
  storage.put(STATUS_NAME, outcomes({ generation, state: "SUPERSEDED" }));
  assert.deepEqual(await wait(releases, generation), expected);
  // Taken up, and not yet given up: the deployer has the last word on it.
  storage.put(STATUS_NAME, outcomes({ generation, state: "IN_PROGRESS", started: iso(0) }));
  const followed = await wait(releases, generation, { 2: () => storage.put(STATUS_NAME, outcomes({ generation, state: "COMPLETED" })) });
  assert.deepEqual(followed, { ok: true, message: "deployed", minutes: 2 });
});

test("a replaced release is not called superseded until status.json, which may hold its failure, has been read", async () => {
  const { storage, releases } = setup();
  const generation = storage.put(RELEASE_NAME, RELEASE);
  storage.put(RELEASE_NAME, { ...RELEASE, commit: NEWER });
  const failed = await wait(releases, generation, { 2: () => storage.put(STATUS_NAME, outcomes({ generation, state: "FAILED", reason: "no such secret" })) });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /did not deploy this release: no such secret/);
  storage.objects.delete(STATUS_NAME);
  const unread = await wait(releases, generation);
  assert.equal(unread.ok, false);
  assert.match(unread.message, /outcome is not known yet/);
});

test("a release not taken up in 10 minutes fails as not known yet", async () => {
  const { storage, releases } = setup();
  const result = await wait(releases, storage.put(RELEASE_NAME, RELEASE));
  assert.equal(result.ok, false);
  assert.equal(result.minutes, TAKE_UP_MS / 60_000);
  assert.match(result.message, /outcome is not known yet: the deployer has not taken the release up after 10 minutes/);
});

test("a rollout has 25 minutes from its recorded start, and again from a new start", async () => {
  const { storage, releases } = setup();
  const generation = storage.put(RELEASE_NAME, RELEASE);
  const inProgress = (minutes) => () => storage.put(STATUS_NAME, outcomes({ generation, state: "IN_PROGRESS", started: iso(minutes) }));
  const once = await wait(releases, generation, { 9: inProgress(9) });
  assert.equal(once.minutes, 9 + ROLLOUT_MS / 60_000);
  assert.match(once.message, /not known yet: the rollout that started at .* has no outcome after 25 minutes/);
  storage.objects.delete(STATUS_NAME);
  const again = await wait(releases, generation, { 9: inProgress(9), 20: inProgress(20) });
  assert.equal(again.minutes, 20 + ROLLOUT_MS / 60_000);
});

test("the wait outlives transient answers, and stops on a refusal", async () => {
  const { storage, releases } = setup();
  const generation = storage.put(RELEASE_NAME, RELEASE);
  storage.next = [() => new Error("reset"), () => new Response("", { status: 500 })];
  const result = await wait(releases, generation, { 1: () => storage.put(STATUS_NAME, outcomes({ generation, state: "COMPLETED" })) });
  assert.equal(result.ok, true);
  storage.next = [() => new Response("", { status: 401 })];
  await assert.rejects(wait(releases, generation), /answered 401/);
});

test("a commit main no longer holds is not released, and one main holds not over a release that comes after it", async () => {
  const HEAD = "c".repeat(40);
  /** GitHub with main at `main`, `toMain` comparing this commit with it and `toReleased` with the released one. */
  const github = (main, toMain, toReleased) => ({
    api: "https://api.github.test",
    repository: "8loop-ai-employees/loan-desk",
    token: "g",
    fetch: /** @type {typeof fetch} */ (async (input) => {
      const { pathname } = new URL(String(input));
      const repo = "/repos/8loop-ai-employees/loan-desk";
      const answers = {
        [`${repo}/branches/main`]: typeof main === "number" ? main : { commit: { sha: main } },
        [`${repo}/compare/${OURS}...${HEAD}`]: toMain,
        [`${repo}/compare/${OURS}...${NEWER}`]: toReleased,
        [`${repo}/compare/${OURS}...${OURS}`]: "identical",
      };
      assert.ok(pathname in answers, pathname);
      const answer = answers[pathname];
      if (typeof answer === "number") return new Response("", { status: answer });
      return Response.json(typeof answer === "string" ? { status: answer } : answer);
    }),
  });
  const superseded = `superseded: commit ${NEWER} was released before this one finished building`;
  assert.equal(await whyNotReleased(github(HEAD, "ahead", "ahead"), OURS, NEWER), superseded);
  // The first release, and the last one's run again.
  assert.equal(await whyNotReleased(github(HEAD, "ahead"), OURS, undefined), null);
  assert.equal(await whyNotReleased(github(HEAD, "ahead"), OURS, OURS), null);
  // main moved back to this commit: it deploys, though the released one comes after it.
  assert.equal(await whyNotReleased(github(OURS), OURS, NEWER), null);
  // main holds this commit, and the released one is older or was dropped by a force push.
  for (const released of ["behind", "diverged", 404]) {
    assert.equal(await whyNotReleased(github(HEAD, "ahead", released), OURS, NEWER), null, String(released));
  }
  // A force push dropped this commit: it is never released, whatever the release is, and no release is blamed.
  const dropped = `not released: main no longer holds commit ${OURS}`;
  for (const toMain of ["diverged", "behind", 404]) {
    for (const released of [undefined, OURS, NEWER]) {
      assert.equal(await whyNotReleased(github(HEAD, toMain, "ahead"), OURS, released), dropped, `${toMain} ${released}`);
    }
  }
  await assert.rejects(whyNotReleased(github(HEAD, "ahead", 500), OURS, NEWER), /GitHub answered 500/);
  await assert.rejects(whyNotReleased(github(404), OURS, NEWER), /GitHub answered 404 for branches\/main/);
});

test("a message with newlines stays one workflow command", () => {
  assert.equal(command("error", "100%\n::set-output::x\r"), "::error::100%25%0A::set-output::x%0D");
});

test("release.mjs writes the app's release, waits for its outcome and exits by it", async () => {
  // Cloud Storage and GitHub stood in for in the script's own process, the deployer with them.
  const stub = `
    const objects = new Map();
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input);
      if (url.pathname === "/repos/8loop-ai-employees/loan-desk/branches/main") return Response.json({ commit: { sha: process.env.MAIN } });
      if (url.host === "api.github.test") return Response.json({ status: "diverged" });
      if (init.headers.authorization !== "Bearer storage-token") return new Response("", { status: 401 });
      if (init.method === "POST") {
        console.log("WROTE " + url.searchParams.get("name") + " " + init.body);
        objects.set("releases/loan-desk/release.json", init.body);
        objects.set("status/loan-desk/status.json", JSON.stringify({ outcomes: [{ generation: "7", state: process.env.STATE, reason: "no such secret" }] }));
        return Response.json({ generation: "7" });
      }
      const text = objects.get(decodeURIComponent(url.pathname.split("/").at(-1)));
      return text ? new Response(text, { headers: { "x-goog-generation": "7" } }) : new Response("", { status: 403 });
    };`;
  const dir = await mkdtemp(path.join(tmpdir(), "app-kit-release-"));
  try {
    await writeFile(path.join(dir, "app.yaml"), "app: loan-desk\ndc: in\nsecrets: [VENDOR_API_KEY]\n");
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ dependencies: { "@8loop/app-kit": "github:8loop-ai-employees/app-kit#v1.0.1" } }));
    const release = (state, main = OURS) =>
      spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, RELEASE_SCRIPT, dir], {
        encoding: "utf8",
        env: {
          ...process.env,
          STATE: state,
          MAIN: main,
          GITHUB_SHA: OURS,
          DIGEST: RELEASE.digest,
          ACCESS_TOKEN: "storage-token",
          GITHUB_TOKEN: "github-token",
          GITHUB_API_URL: "https://api.github.test",
          GITHUB_REPOSITORY: "8loop-ai-employees/loan-desk",
        },
      });
    const done = release("COMPLETED");
    assert.equal(done.status, 0, done.stdout + done.stderr);
    const wrote = JSON.stringify({ digest: RELEASE.digest, env: {}, secrets: ["VENDOR_API_KEY"], kit_version: "1.0.1", commit: OURS });
    assert.ok(done.stdout.includes(`WROTE releases/loan-desk/release.json ${wrote}\n`), done.stdout);
    assert.ok(done.stdout.includes(`::notice::deployed ${OURS} to https://loan-desk.apps.in.8loop.org`), done.stdout);
    const failed = release("FAILED");
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /^::error::the deployer did not deploy this release: no such secret\./m);
    const dropped = release("COMPLETED", NEWER);
    assert.equal(dropped.status, 0, dropped.stdout + dropped.stderr);
    assert.equal(dropped.stdout, `::notice::not released: main no longer holds commit ${OURS}\n`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
