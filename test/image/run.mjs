#!/usr/bin/env node
// The container test of the platform's recipe, image/Dockerfile, which every app is built with unless
// it owns its image, run from the kit's root with `node test/image/run.mjs [app]`. It needs `docker` on
// PATH and takes about three minutes, most of it the watchdog's. `app` is an app's directory, this
// directory's small app by default: app-template is private, so the kit's CI cannot check it out.
//
// 1. The recipe builds a copy of the app: a build stage with git, dev dependencies and no
//    NODE_ENV, which never sees the runner's environment; a run stage with neither git nor dev
//    dependencies, for linux/amd64, as uid 1000, where only /tmp can be written.
// 2. Meanwhile, with a queue added whose handler blocks the event loop, the container, run with no --init,
//    starts with tini as PID 1 and exits within 45 seconds of the handler's signal.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const APP = path.resolve(process.argv[2] ?? path.join(KIT, "test/image/app"));
const POSTGRES = "postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9";
const PLATFORM = "linux/amd64";
const EXPIRE_IN_MS = 2 * 60_000;
const SIGNAL_TO_EXIT_MS = 45_000;
const WAIT_FOR_STOP_MS = 5 * 60_000;
/** What GitHub gives a job that may request an OIDC token; the build must not see it. */
const RUNNER_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.invalid/request",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "not-a-real-token",
};

const run = randomBytes(4).toString("hex");
const names = {
  build: `app-kit-image-test:${run}-build`,
  image: `app-kit-image-test:${run}`,
  network: `app-kit-image-${run}`,
  db: `app-kit-image-db-${run}`,
  app: `app-kit-image-app-${run}`,
};
const password = randomBytes(12).toString("hex");
const appEnv = [
  ["PORT", "8080"],
  ["DATABASE_URL", `postgres://postgres:${password}@${names.db}:5432/postgres`],
  ["OIDC_ISSUER", "https://issuer.example.com"],
  ["OIDC_CLIENT_ID", "image-test"],
  ["TENANT_ID", "1"],
  ["SESSION_SECRET", randomBytes(32).toString("hex")],
  ["HOOK_SECRET", randomBytes(32).toString("hex")],
  ["PUBLIC_URL", "https://image-test.example.com"],
  ["PLATFORM_TICK_SA", "apps-tick@example.iam.gserviceaccount.com"],
].flatMap(([k, v]) => ["-e", `${k}=${v}`]);

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ check?: boolean, cwd?: string, timeoutMs?: number }} [options]
 */
function exec(command, args, { check = true, cwd = KIT, timeoutMs } = {}) {
  const r = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...RUNNER_ENV },
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });
  if (r.error) throw new Error(`${command} ${args[0]}: ${r.error.message}`);
  if (check && r.status !== 0) throw new Error(`${command} ${args[0]} exited ${r.status}:\n${r.stdout}\n${r.stderr}`);
  return r;
}

/** @param {string[]} args @param {Parameters<typeof exec>[2]} [options] */
const docker = (args, options) => exec("docker", args, options);

/** What `sh -c script` prints in a fresh container of the image. */
const inImage = (image, script) =>
  docker(["run", "--rm", "--platform", PLATFORM, "--entrypoint", "sh", image, "-c", script]).stdout.trim();

function logs(container) {
  const r = docker(["logs", container]);
  return `${r.stdout}\n${r.stderr}`.split("\n").flatMap((line) => {
    try {
      return line.startsWith("{") ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {boolean} ok @param {string} what */
function expect(ok, what) {
  if (!ok) throw new Error(`FAIL: ${what}`);
  console.log(`ok: ${what}`);
}

/**
 * Makes `dir` a copy of the app as a checkout has it, locked, with the blocking queue and a build that
 * records its env and leaves a directory anyone can write and one the app's user owns.
 * @param {string} dir
 * @returns {string[]} the packages, as paths, only the app's dev dependencies need
 */
function prepareApp(dir) {
  cpSync(APP, dir, { recursive: true, filter: (src) => !["node_modules", "dist", ".git"].includes(path.basename(src)) });
  const file = path.join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  // This checkout's kit, not the release the app names: a kit's CI runs before its tag is pushed.
  const tarball = exec("npm", ["pack", "--silent", "--pack-destination", dir]).stdout.trim();
  pkg.dependencies["@8loop/app-kit"] = `file:./${tarball}`;
  pkg.scripts.build += " && env > dist/build-env.txt && mkdir -m 777 dist/open && mkdir dist/owned && chown 1000:1000 dist/owned";
  writeFileSync(file, JSON.stringify(pkg, null, 2));
  // The app's own ignore file must not decide what the recipe builds from.
  writeFileSync(path.join(dir, ".dockerignore"), "server\n");
  writeFileSync(path.join(dir, ".env"), "LOCAL_ONLY=1\n");
  writeFileSync(path.join(dir, "server/.env"), "LOCAL_ONLY=1\n");
  // Read by the install, as a registry token would be, and never needed by the app.
  writeFileSync(path.join(dir, ".npmrc"), "fund=false\n");
  writeFileSync(path.join(dir, "server/.npmrc"), "fund=false\n");
  copyFileSync(path.join(KIT, "test/image/block.mjs"), path.join(dir, "server/block.mjs"));
  appendFileSync(
    path.join(dir, "server/index.mjs"),
    '\nimport { sendAndTick } from "./block.mjs";\nawait sendAndTick();\n',
  );
  // Also on an app that has a lockfile: it locks the release the app names, not the tarball.
  exec("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir });
  const lock = JSON.parse(readFileSync(path.join(dir, "package-lock.json"), "utf8"));
  return Object.keys(lock.packages).filter((p) => lock.packages[p].dev);
}

function buildImage(dir) {
  const build = ["build", "--platform", PLATFORM, "-f", path.join(KIT, "image/Dockerfile")];
  console.log("building the image");
  docker([...build, "--target", "build", "-t", names.build, dir]);
  docker([...build, "-t", names.image, dir]);
}

/** @param {string[]} devOnly */
function checkImage(devOnly) {
  expect(inImage(names.build, "git --version").startsWith("git version"), "the build stage has git");
  expect(inImage(names.build, 'echo "[$NODE_ENV]"') === "[]", "the build stage sets no NODE_ENV");
  const buildEnv = inImage(names.image, "cat dist/build-env.txt");
  expect(/^PATH=/m.test(buildEnv) && !/ACTIONS_|not-a-real-token/.test(buildEnv), "the app's build sees nothing of the runner's environment");
  expect(!/^NODE_ENV=/m.test(buildEnv), "the app's build ran without NODE_ENV");

  const config = JSON.parse(docker(["inspect", names.image]).stdout)[0];
  expect(config.Architecture === "amd64" && config.Os === "linux", "the image is linux/amd64");
  expect(config.Config.User === "1000:1000" && inImage(names.image, "id -u") === "1000", "it runs as uid 1000");
  expect(config.Config.Env.includes("NODE_ENV=production"), "the run stage sets NODE_ENV=production");
  expect(
    JSON.stringify([config.Config.Entrypoint, config.Config.Cmd]) === '[["tini","--"],["node","server/index.mjs"]]',
    "tini runs node server/index.mjs",
  );
  expect(inImage(names.image, "command -v git || true") === "", "the run stage has no git");
  const left = inImage(names.image, `for d in ${devOnly.join(" ")}; do [ ! -e "$d" ] || echo "$d"; done`);
  expect(devOnly.length > 0 && left === "", `the run stage has no dev dependency ${left}`.trim());
  expect(
    inImage(names.image, "if [ ! -e .env ] && [ ! -e server/.env ] && [ -e server/index.mjs ]; then echo yes; fi") === "yes",
    "the recipe's ignore file is used, not the app's, and a local .env, nested ones too, stays out of the image",
  );
  expect(inImage(names.image, "[ -e .npmrc ] || [ -e server/.npmrc ] || echo gone") === "gone", "the run stage has no .npmrc, nested ones neither");
  const writable = inImage(names.image, "find / \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o \\( -type d -o -type f \\) -writable -print 2>/dev/null || true");
  expect(writable === "/tmp", `only /tmp can be written (${writable.split("\n").slice(0, 5).join(", ")})`);
}

/** Starts the image on a job that blocks its event loop, and returns once the handler has started. */
async function startBlocked() {
  docker(["network", "create", names.network]);
  docker(["run", "-d", "--name", names.db, "--network", names.network, "-e", `POSTGRES_PASSWORD=${password}`, POSTGRES]);
  for (let i = 0; docker(["exec", names.db, "pg_isready", "-U", "postgres", "-h", "localhost"], { check: false }).status !== 0; i++) {
    if (i > 60) throw new Error("postgres did not start");
    await sleep(1_000);
  }
  console.log("running the image, with no --init, on a job that blocks its event loop (about 100 s)");
  docker(["run", "-d", "--platform", PLATFORM, "--name", names.app, "--network", names.network, ...appEnv, names.image]);
  for (let i = 0; !logs(names.app).some((l) => l.msg === "job.started"); i++) {
    if (i > 60) throw new Error("the job never started");
    await sleep(1_000);
  }
  expect(docker(["exec", names.app, "cat", "/proc/1/comm"]).stdout.trim() === "tini", "the server started, with tini as PID 1");
}

function checkWatchdog() {
  const exitCode = Number(docker(["wait", names.app], { timeoutMs: WAIT_FOR_STOP_MS }).stdout.trim());
  const stoppedAt = Date.parse(JSON.parse(docker(["inspect", names.app]).stdout)[0].State.FinishedAt);
  const lines = logs(names.app);
  const started = lines.find((l) => l.msg === "job.started");
  const failed = lines.find((l) => l.msg === "job.failed" && l.signalAt);
  expect(Boolean(failed) && failed.id === started.id, "the watchdog logged job.failed for the blocked job");
  const signalAt = Date.parse(failed.signalAt);
  expect(Math.abs(signalAt - (Date.parse(started.time) + EXPIRE_IN_MS - 60_000)) < 5_000, "the handler's signal was due a minute before expireIn");
  expect(exitCode === 137, `the server was killed (exit ${exitCode})`);
  expect(
    stoppedAt >= signalAt && stoppedAt - signalAt <= SIGNAL_TO_EXIT_MS,
    `the container exited ${Math.round((stoppedAt - signalAt) / 1000)} s after the signal, within ${SIGNAL_TO_EXIT_MS / 1000} s`,
  );
}

let failed = false;
let dir = "";
try {
  dir = mkdtempSync(path.join(tmpdir(), "app-kit-image-"));
  const devOnly = prepareApp(dir);
  buildImage(dir);
  await startBlocked();
  checkImage(devOnly);
  checkWatchdog();
  console.log("PASS");
} catch (err) {
  failed = true;
  console.error(err instanceof Error ? err.message : err);
  const r = docker(["logs", "--tail", "40", names.app], { check: false });
  if (r.status === 0) console.error(`--- ${names.app}\n${r.stdout}${r.stderr}`);
} finally {
  for (const c of [names.app, names.db]) docker(["rm", "-f", c], { check: false });
  docker(["network", "rm", names.network], { check: false });
  docker(["rmi", "-f", names.image, names.build], { check: false });
  if (dir) rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
