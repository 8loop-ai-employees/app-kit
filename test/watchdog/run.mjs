#!/usr/bin/env node
// The watchdog's container test, run from the kit's root with `node test/watchdog/run.mjs`. It needs
// `docker` on PATH and takes about three minutes:
//
// 1. A server started without an init refuses to run as PID 1.
// 2. Under `docker run --init`, a job whose handler blocks the event loop has job.failed logged and
//    its process gone within 45 seconds: before Cloud Run's liveness probe, which would stop the
//    instance 50 to 60 seconds after the loop blocks, with no line that names the job.
// 3. Beside it, a job whose handler only ignores its signal, due at expireIn minus a minute, has its
//    process gone 30 to 45 seconds after the signal.
// 4. A server restarted once the blocked one has stopped starts the blocked job's next attempt, under the same id, only once its
//    expireIn has passed since the first attempt started.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const JOB_ID = "6f1c2a52-8d3e-4b7a-9c41-0e5d7f8a9b10";
const IGNORE_JOB_ID = "6f1c2a52-8d3e-4b7a-9c41-0e5d7f8a9b11";
const POSTGRES = "postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9";
const EXPIRE_IN_MS = 2 * 60_000;
const STOP_WITHIN_MS = 45_000;
/** What a handler gets after its signal before the watchdog stops the process. */
const SIGNAL_GRACE_MS = 30_000;
/** The later server stops in about 100 s; past this, the watchdog failed and the wait gives up. */
const WAIT_FOR_STOP_MS = 5 * 60_000;

const run = randomBytes(4).toString("hex");
const names = {
  image: `app-kit-watchdog-test:${run}`,
  network: `app-kit-watchdog-${run}`,
  db: `app-kit-watchdog-db-${run}`,
  pid1: `app-kit-watchdog-pid1-${run}`,
  first: `app-kit-watchdog-first-${run}`,
  ignore: `app-kit-watchdog-ignore-${run}`,
  second: `app-kit-watchdog-second-${run}`,
};
const password = randomBytes(12).toString("hex");
const appEnv = [
  ["DATABASE_URL", `postgres://postgres:${password}@${names.db}:5432/postgres`],
  ["OIDC_ISSUER", "https://issuer.example.com"],
  ["OIDC_CLIENT_ID", "watchdog-test"],
  ["TENANT_ID", "1"],
  ["SESSION_SECRET", randomBytes(32).toString("hex")],
  ["PUBLIC_URL", "https://watchdog-test.example.com"],
  ["PLATFORM_TICK_SA", "apps-tick@example.iam.gserviceaccount.com"],
].flatMap(([k, v]) => ["-e", `${k}=${v}`]);

/**
 * @param {string[]} args
 * @param {{ check?: boolean, quiet?: boolean, timeoutMs?: number }} [options]
 */
function docker(args, { check = true, quiet = false, timeoutMs } = {}) {
  const r = spawnSync("docker", args, { cwd: KIT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs });
  if (r.error) throw new Error(`docker ${args[0]}: ${r.error.message}`);
  if (check && r.status !== 0) {
    throw new Error(`docker ${args[0]} exited ${r.status}:\n${r.stderr || r.stdout}`);
  }
  if (!quiet && r.stderr && r.status !== 0) process.stderr.write(r.stderr);
  return r;
}

/** @param {string} container */
function logs(container) {
  const r = docker(["logs", container], { quiet: true });
  return `${r.stdout}\n${r.stderr}`
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const message = (l) => l.msg;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * When the container stopped, by the runtime's clock, which is the clock its log lines carry.
 * Docker prints RFC 3339; Podman prints `2006-01-02 15:04:05.999999999 -0700 MST`.
 * @param {string} container
 */
function finishedAt(container) {
  const raw = docker(["inspect", "-f", "{{.State.FinishedAt}}", container]).stdout.trim();
  const podman = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(\.\d+)? ([+-]\d\d)(\d\d)/.exec(raw);
  const iso = podman ? `${podman[1]}T${podman[2]}${(podman[3] ?? "").slice(0, 4)}${podman[4]}:${podman[5]}` : raw;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) throw new Error(`cannot read FinishedAt ${raw}`);
  return at;
}

/** @param {boolean} ok @param {string} what */
function expect(ok, what) {
  if (!ok) throw new Error(`FAIL: ${what}`);
  console.log(`ok: ${what}`);
}

/** @param {string} container @param {string[]} [extra] */
function startServer(container, extra = []) {
  docker(["run", "-d", "--init", "--name", container, "--network", names.network, ...appEnv, ...extra, names.image]);
}

/** @param {number} ms @param {string} what @param {string} since */
function expectWithin(ms, what, since) {
  expect(ms >= 0 && ms <= STOP_WITHIN_MS, `${what} ${Math.round(ms / 1000)} s ${since}, within ${STOP_WITHIN_MS / 1000} s`);
}

/**
 * Waits for the watchdog to stop the server, and checks it logged job.failed for the first attempt.
 * @param {string} container @param {string} queue @param {string} id
 */
function waitForStop(container, queue, id) {
  const exitCode = Number(docker(["wait", container], { timeoutMs: WAIT_FOR_STOP_MS }).stdout.trim());
  const lines = logs(container);
  const started = lines.find((l) => message(l) === "job.started" && l.attempt === 0);
  expect(started?.id === id, `the ${queue} job's first attempt started`);
  const failed = lines.find((l) => message(l) === "job.failed" && l.reason);
  expect(failed?.job === queue && failed.id === id, `the watchdog logged job.failed for the ${queue} job`);
  return { exitCode, lines, failed, startedAt: Date.parse(started.time), stoppedAt: finishedAt(container) };
}

async function main() {
  console.log("building the test image");
  docker(["build", "-q", "-t", names.image, "-f", "test/watchdog/Dockerfile", "."]);
  docker(["network", "create", names.network]);
  docker(["run", "-d", "--name", names.db, "--network", names.network, "-e", `POSTGRES_PASSWORD=${password}`, POSTGRES]);
  for (let i = 0; ; i++) {
    if (docker(["exec", names.db, "pg_isready", "-U", "postgres", "-h", "localhost"], { check: false, quiet: true }).status === 0) break;
    if (i > 60) throw new Error("postgres did not start");
    await sleep(1_000);
  }

  // 1. Without an init, Node would be PID 1, where its own SIGKILL never lands.
  docker(["run", "--name", names.pid1, "--network", names.network, ...appEnv, names.image], { check: false, quiet: true, timeoutMs: 60_000 });
  const pid1Code = Number(docker(["inspect", "-f", "{{.State.ExitCode}}", names.pid1]).stdout.trim());
  const pid1Out = `${docker(["logs", names.pid1], { quiet: true }).stderr}${docker(["logs", names.pid1], { quiet: true }).stdout}`;
  expect(pid1Code !== 0 && /PID 1/.test(pid1Out), "a server run without an init refuses to start as PID 1");

  console.log("starting a server whose job blocks its event loop and one whose job ignores its signal (about 100 s)");
  startServer(names.first, ["-e", "QUEUE=block", "-e", `JOB_ID=${JOB_ID}`, "-e", "SEND=1"]);
  startServer(names.ignore, ["-e", "QUEUE=ignore", "-e", `JOB_ID=${IGNORE_JOB_ID}`, "-e", "SEND=1"]);

  // 2. The first attempt blocks the event loop until the watchdog stops the process.
  const blocked = waitForStop(names.first, "block", JOB_ID);
  expect(
    blocked.lines.some((l) => message(l) === "watchdog.sigterm") && blocked.lines.some((l) => message(l) === "watchdog.sigkill"),
    "the watchdog sent SIGTERM, then SIGKILL",
  );
  expect(blocked.exitCode === 137, `the blocked server was killed (exit ${blocked.exitCode})`);
  expect(blocked.failed.blockedMs >= 30_000, `its job.failed says the event loop was blocked, for ${blocked.failed.blockedMs} ms`);
  const startedAt = blocked.startedAt;
  expectWithin(blocked.stoppedAt - startedAt, "it exited", "after the job started");

  // Polling the queue from here on, so a retry that came due early would start early.
  console.log("restarting the blocked server");
  startServer(names.second, ["-e", "QUEUE=block"]);

  // 3. The other's event loop is free, so it is left until its signal has passed, then drains.
  const ignored = waitForStop(names.ignore, "ignore", IGNORE_JOB_ID);
  const signalAt = Date.parse(ignored.failed.signalAt);
  expect(Math.abs(signalAt - (ignored.startedAt + EXPIRE_IN_MS - 60_000)) < 5_000, "the handler's signal was due a minute before expireIn");
  const signalled = ignored.lines.find((l) => message(l) === "test.signalled");
  expect(Math.abs(Date.parse(signalled?.time) - signalAt) < 1_000, "the handler received it then");
  const failedAfter = Date.parse(ignored.failed.time) - signalAt;
  expect(failedAfter >= SIGNAL_GRACE_MS, `its job.failed was logged ${Math.round(failedAfter / 1000)} s after the signal, not sooner than ${SIGNAL_GRACE_MS / 1000} s`);
  expectWithin(ignored.stoppedAt - signalAt, "the server that ignored it exited", "after the signal");

  // 4. The new server retries the job only once the first attempt's expireIn has passed.
  /** @type {any} */
  let started1 = null;
  for (let i = 0; !started1; i++) {
    if (i > 120) throw new Error("the second attempt never started");
    await sleep(2_000);
    started1 = logs(names.second).find((l) => message(l) === "job.started" && l.attempt === 1);
  }
  const gap = Date.parse(started1.time) - startedAt;
  expect(started1.id === JOB_ID, "the next attempt kept the job's id");
  expect(gap >= EXPIRE_IN_MS, `the next attempt started ${Math.round(gap / 1000)} s after the first, not before expireIn`);
  for (let i = 0; !logs(names.second).some((l) => message(l) === "job.completed" && l.attempt === 1); i++) {
    if (i > 30) throw new Error("the second attempt never completed");
    await sleep(1_000);
  }
  expect(true, "the next attempt completed");
}

let failed = false;
try {
  await main();
  console.log("PASS");
} catch (err) {
  failed = true;
  console.error(err instanceof Error ? err.message : err);
  for (const c of [names.first, names.ignore, names.second]) {
    const r = docker(["logs", "--tail", "40", c], { check: false, quiet: true });
    if (r.status === 0) console.error(`--- ${c}\n${r.stdout}${r.stderr}`);
  }
} finally {
  for (const c of [names.second, names.ignore, names.first, names.pid1, names.db]) docker(["rm", "-f", c], { check: false, quiet: true });
  docker(["network", "rm", names.network], { check: false, quiet: true });
  docker(["rmi", "-f", names.image], { check: false, quiet: true });
}
process.exit(failed ? 1 : 0);
