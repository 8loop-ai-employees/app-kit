#!/usr/bin/env node
// deploy.yml's last step: `release.mjs <app dir>` hands the pushed image to the DC's deployer, by
// writing releases/<app>/release.json, and waits for the outcome the deployer records for it in
// status/<app>/status.json. Signed in as dep-<app>, which may write the one and read both.
import { realpathSync } from "node:fs";
import { setTimeout as sleepFor } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readRelease, resolveApp } from "./app.mjs";
import { command, whyNotReleased } from "./github.mjs";

const POLL_MS = 10_000;
/** How long the deployer may take to start on a release: its sweep finds one within 5 minutes. */
export const TAKE_UP_MS = 10 * 60_000;
/** How long a rollout may run from its recorded start: the deployer follows one for 15 minutes. */
export const ROLLOUT_MS = 25 * 60_000;
const WRITE_ATTEMPTS = 5;

/**
 * @typedef {{ status: number, body: any, generation: string | null }} Answer
 * @typedef {{ digest: string, env: Record<string, string>, secrets: string[], kit_version: string, commit: string }} Release
 * @typedef {{ generation: string, state: string, reason?: string, started?: string, at?: string }} Outcome
 * @typedef {{ ok: boolean, message: string }} Result
 */

/** A failure a later try may not meet: a network error, a 429 or a 5xx. */
class Transient extends Error {}

/** The releases bucket, as dep-<app> sees it. */
export class Releases {
  /** @param {{ bucket: string, app: string, token: string, endpoint?: string, fetch?: typeof fetch }} options */
  constructor({ bucket, app, token, endpoint = "https://storage.googleapis.com", fetch: send = fetch }) {
    this.bucket = bucket;
    this.release = `releases/${app}/release.json`;
    this.status = `status/${app}/status.json`;
    this.token = token;
    this.endpoint = endpoint;
    this.send = send;
  }

  /** @param {string} url @param {RequestInit} [init] */
  async call(url, init = {}) {
    let res;
    let text;
    try {
      res = await this.send(`${this.endpoint}${url}`, {
        ...init,
        headers: { ...init.headers, authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(30_000),
      });
      text = await res.text();
    } catch (err) {
      throw new Transient(`Cloud Storage could not be reached: ${/** @type {Error} */ (err).message}`);
    }
    if (res.status === 429 || res.status >= 500) throw new Transient(`Cloud Storage answered ${res.status}`);
    return { res, text };
  }

  /**
   * The object and its generation; null when there is none. An account that may read one object but
   * not list the bucket is answered 403, not 404, for an object that does not exist.
   * @param {string} name
   * @returns {Promise<{ value: any, generation: string } | null>}
   */
  async read(name) {
    const { res, text } = await this.call(`/storage/v1/b/${this.bucket}/o/${encodeURIComponent(name)}?alt=media`);
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`reading ${name}: Cloud Storage answered ${res.status}`);
    const generation = res.headers.get("x-goog-generation");
    if (!generation) throw new Error(`reading ${name}: Cloud Storage named no generation`);
    return { value: JSON.parse(text), generation };
  }

  /**
   * Writes release.json only over `ifGeneration` (0: only if there is none). Null when that is no
   * longer its generation.
   * @param {Release} release
   * @param {string} ifGeneration
   * @returns {Promise<string | null>} the generation written
   */
  async write(release, ifGeneration) {
    const query = new URLSearchParams({ uploadType: "media", name: this.release, ifGenerationMatch: ifGeneration });
    const { res, text } = await this.call(`/upload/storage/v1/b/${this.bucket}/o?${query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(release),
    });
    if (res.status === 412) return null;
    if (!res.ok) throw new Error(`writing ${this.release}: Cloud Storage answered ${res.status}`);
    return JSON.parse(text).generation;
  }
}

/** @param {any} release @returns {string} */
const commitOf = (release) => (/^[0-9a-f]{40}$/.test(release?.commit) ? `commit ${release.commit}` : "a newer release");

/**
 * Writes the release, unless there is a reason not to.
 * @param {object} options
 * @param {Releases} options.releases
 * @param {Release} options.release
 * @param {(released: string | undefined) => Promise<string | null>} options.whyNot why this commit must not be released over that one, if it must not
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 * @returns {Promise<{ generation: string } | { notReleased: string }>}
 */
export async function writeRelease({ releases, release, whyNot, sleep = sleepFor }) {
  const wanted = JSON.stringify(release);
  let sent = false;
  for (let attempt = 1; ; attempt++) {
    try {
      const current = await releases.read(releases.release);
      // A write whose answer was lost may have landed, even after a later try had read; writing it
      // again would be a second release.
      if (sent && current && JSON.stringify(current.value) === wanted) return { generation: current.generation };
      const reason = await whyNot(current?.value.commit);
      if (reason) return { notReleased: reason };
      sent = true;
      const generation = await releases.write(release, current?.generation ?? "0");
      if (generation) return { generation };
      if (attempt >= WRITE_ATTEMPTS) throw new Error(`${releases.release} kept changing while this release was written`);
    } catch (err) {
      if (!(err instanceof Transient) || attempt >= WRITE_ATTEMPTS) throw err;
    }
    await sleep(attempt * 1_000);
  }
}

/**
 * Follows the release until the deployer records how it ended.
 * @param {object} options
 * @param {Releases} options.releases
 * @param {string} options.generation the release's
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 * @param {(line: string) => void} [options.log]
 * @returns {Promise<Result>}
 */
export async function waitForOutcome({ releases, generation, now = Date.now, sleep = sleepFor, log = console.log }) {
  let deadline = now() + TAKE_UP_MS;
  let started = "";
  for (;;) {
    let problem = "";
    try {
      // release.json first: one read after status.json could be newer than the outcomes it is
      // judged with, and pass a release whose own outcome had just been recorded.
      const current = await releases.read(releases.release);
      const status = await releases.read(releases.status);
      /** @type {Outcome | undefined} */
      const outcome = status?.value.outcomes?.find((/** @type {Outcome} */ o) => o.generation === generation);
      if (outcome?.state === "COMPLETED") return { ok: true, message: "deployed" };
      if (outcome?.state === "FAILED") {
        return { ok: false, message: `the deployer did not deploy this release: ${outcome.reason || "it gave no reason"}. The previous version keeps serving.` };
      }
      const replaced = current !== null && current.generation !== generation;
      // With no status read, refused or not there yet, the release's own outcome may still be FAILED.
      if (outcome?.state === "SUPERSEDED" || (status && !outcome && replaced)) {
        return { ok: true, message: `superseded: ${replaced ? commitOf(current.value) : "a newer release"} was released in its place, and its own run reports whether it deployed` };
      }
      const start = outcome?.started ?? outcome?.at;
      if (start && start !== started) {
        log(`${started ? "the deployer started the rollout again" : "the deployer started the rollout"} at ${start}`);
        started = start;
        deadline = Date.parse(start) + ROLLOUT_MS;
      }
    } catch (err) {
      if (!(err instanceof Transient)) throw err;
      problem = ` The last look failed: ${err.message}.`;
    }
    if (now() >= deadline) {
      const waited = started
        ? `the rollout that started at ${started} has no outcome after ${ROLLOUT_MS / 60_000} minutes`
        : `the deployer has not taken the release up after ${TAKE_UP_MS / 60_000} minutes`;
      return {
        ok: false,
        message: `the outcome is not known yet: ${waited}.${problem} The deployer still records it, and posts a failure to #app-alerts.`,
      };
    }
    await sleep(POLL_MS);
  }
}

/** @param {string} name */
function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main() {
  const dir = process.argv[2] ?? ".";
  const app = await resolveApp(dir);
  const commit = env("GITHUB_SHA");
  const release = await readRelease(dir, { digest: env("DIGEST"), commit });
  const releases = new Releases({ bucket: app.bucket, app: app.app, token: env("ACCESS_TOKEN") });
  const github = { api: env("GITHUB_API_URL"), repository: env("GITHUB_REPOSITORY"), token: env("GITHUB_TOKEN") };
  const written = await writeRelease({
    releases,
    release,
    whyNot: (released) => whyNotReleased(github, commit, released),
  });
  if ("notReleased" in written) {
    console.log(command("notice", written.notReleased));
    return;
  }
  console.log(`released ${commit} as generation ${written.generation}; waiting for the deployer`);
  const result = await waitForOutcome({ releases, generation: written.generation });
  console.log(command(result.ok ? "notice" : "error", result.message === "deployed" ? `deployed ${commit} to ${app.url}` : result.message));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.log(command("error", /** @type {Error} */ (err).message));
    process.exitCode = 1;
  }
}
