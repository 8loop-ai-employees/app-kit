#!/usr/bin/env node
// The watchdog's container test, run from the kit's root with `node test/watchdog/run.mjs`. It needs
// `docker` on PATH and takes about four minutes:
//
// 1. A server started without an init refuses to run as PID 1.
// 2. Under `docker run --init`, a job whose handler blocks the event loop gets its signal at
//    expireIn minus a minute; the watchdog thread then logs job.failed and stops the process, which
//    exits within 45 seconds of the signal.
// 3. A restarted server starts the job's next attempt, under the same id, only once its expireIn
//    has passed since the first attempt started.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const JOB_ID = "6f1c2a52-8d3e-4b7a-9c41-0e5d7f8a9b10";
const POSTGRES = "postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9";
const EXPIRE_IN_MS = 2 * 60_000;
const SIGNAL_TO_EXIT_MS = 45_000;
/** The blocked server stops in about 100 s; past this, the watchdog failed and the wait gives up. */
const WAIT_FOR_STOP_MS = 5 * 60_000;

const run = randomBytes(4).toString("hex");
const names = {
  image: `app-kit-watchdog-test:${run}`,
  network: `app-kit-watchdog-${run}`,
  db: `app-kit-watchdog-db-${run}`,
  pid1: `app-kit-watchdog-pid1-${run}`,
  first: `app-kit-watchdog-first-${run}`,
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

  // 2. The first attempt blocks the event loop until the watchdog stops the process.
  console.log("starting the server whose job blocks its event loop (about 100 s)");
  startServer(names.first, ["-e", "SEND=1"]);
  const exitCode = Number(docker(["wait", names.first], { timeoutMs: WAIT_FOR_STOP_MS }).stdout.trim());
  const first = logs(names.first);
  const started0 = first.find((l) => message(l) === "job.started" && l.attempt === 0);
  const failed = first.find((l) => message(l) === "job.failed" && l.reason);
  expect(Boolean(started0) && started0.id === JOB_ID, "the job's first attempt started");
  expect(Boolean(failed) && failed.job === "block" && failed.id === JOB_ID, "the watchdog logged job.failed for it");
  expect(
    first.some((l) => message(l) === "watchdog.sigterm") && first.some((l) => message(l) === "watchdog.sigkill"),
    "the watchdog sent SIGTERM, then SIGKILL",
  );
  expect(exitCode === 137, `the server was killed (exit ${exitCode})`);
  const signalAt = Date.parse(failed.signalAt);
  const startedAt = Date.parse(started0.time);
  expect(Math.abs(signalAt - (startedAt + EXPIRE_IN_MS - 60_000)) < 5_000, "the handler's signal was due a minute before expireIn");
  const stoppedAt = finishedAt(names.first);
  expect(
    stoppedAt >= signalAt && stoppedAt - signalAt <= SIGNAL_TO_EXIT_MS,
    `the container exited ${Math.round((stoppedAt - signalAt) / 1000)} s after the signal, within ${SIGNAL_TO_EXIT_MS / 1000} s`,
  );

  // 3. A new server retries the job only once the first attempt's expireIn has passed.
  console.log("restarting the server (about 60 s)");
  startServer(names.second);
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
  for (const c of [names.first, names.second]) {
    const r = docker(["logs", "--tail", "40", c], { check: false, quiet: true });
    if (r.status === 0) console.error(`--- ${c}\n${r.stdout}${r.stderr}`);
  }
} finally {
  for (const c of [names.second, names.first, names.pid1, names.db]) docker(["rm", "-f", c], { check: false, quiet: true });
  docker(["network", "rm", names.network], { check: false, quiet: true });
  docker(["rmi", "-f", names.image], { check: false, quiet: true });
}
process.exit(failed ? 1 : 0);
