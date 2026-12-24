import { Worker } from "node:worker_threads";
import pino from "pino";
import { log } from "../log.js";

/**
 * @typedef {object} Watchdog
 * @property {(key: string, entry: { job: string, id: string, attempt: number, signalAt: number, deadline: number }) => void} arm
 *   `signalAt` and `deadline` are epoch ms on the wall clock: at `deadline` the process is stopped
 * @property {(key: string) => void} disarm
 * @property {() => Promise<void>} stop
 */

/**
 * Starts the watchdog thread. Once an armed job's deadline passes, or the main event loop has been
 * blocked for `blockedMs` while a job is armed, it logs `job.failed`, sends the process SIGTERM and,
 * `killDelayMs` later, SIGKILL. The main loop counts beats in memory it shares with the thread; a
 * count that stops rising is a blocked loop. Signals reach Node only when it is not PID 1 (see
 * `assertNotPid1`).
 * A thread that ends other than through `stop()` leaves jobs unguarded, so it logs
 * `watchdog.exited` and calls `onLost`, by default stopping the process as the watchdog itself
 * would.
 * @param {{ killDelayMs: number, blockedMs: number, checkEveryMs?: number, onLost?: () => void, thread?: URL }} options
 *   `thread` replaces the watchdog's thread, for tests.
 * @returns {Watchdog}
 */
export function startWatchdog({
  killDelayMs,
  blockedMs,
  checkEveryMs = 250,
  onLost = () => process.kill(process.pid, "SIGTERM"),
  thread = new URL("./watchdog-thread.js", import.meta.url),
}) {
  const messageKey = /** @type {any} */ (log)[pino.symbols.messageKeySym] ?? "msg";
  const beats = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(thread, {
    workerData: { killDelayMs, blockedMs, checkEveryMs, messageKey, beats },
  });
  const beat = setInterval(() => Atomics.add(beats, 0, 1), checkEveryMs);
  beat.unref();
  let stopping = false;
  worker.unref();
  worker.on("error", (err) => log.error({ err }, "watchdog.error"));
  worker.on("exit", (code) => {
    clearInterval(beat);
    if (stopping) return;
    log.error({ code }, "watchdog.exited");
    onLost();
  });
  return {
    arm(key, entry) {
      worker.postMessage({ type: "arm", key, ...entry });
    },
    disarm(key) {
      worker.postMessage({ type: "disarm", key });
    },
    async stop() {
      stopping = true;
      await worker.terminate();
    },
  };
}

/**
 * Throws when this process is PID 1: Linux drops a signal a process sends itself as a container's
 * init unless it handles it, and SIGKILL it never does, so the watchdog could not stop it. The image
 * runs Node as the child of `tini`.
 * @param {number} [pid]
 */
export function assertNotPid1(pid = process.pid) {
  if (pid === 1) {
    throw new Error("app-kit: refusing to start as PID 1; run node as the child of an init such as tini (docker run --init)");
  }
}
