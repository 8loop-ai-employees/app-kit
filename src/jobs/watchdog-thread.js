// The watchdog's thread. Its lines go to fd 1 with writeSync: a worker's console and process.stdout
// are relayed through the main thread's event loop, which the handler it is stopping may be
// blocking.
import { writeSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const { killDelayMs, checkEveryMs, messageKey } = /** @type {{ killDelayMs: number, checkEveryMs: number, messageKey: string }} */ (
  workerData
);

/** @type {Map<string, { job: string, id: string, attempt: number, signalAt: number, deadline: number }>} */
const armed = new Map();
let stopping = false;

parentPort?.on("message", (m) => {
  if (m.type === "arm") armed.set(m.key, m);
  else if (m.type === "disarm") armed.delete(m.key);
});

/**
 * Best-effort: a stdout that fails must not keep the signals below from being sent.
 * @param {string} severity
 * @param {string} message
 * @param {Record<string, unknown>} fields
 */
function line(severity, message, fields) {
  try {
    writeSync(1, `${JSON.stringify({ severity, time: new Date().toISOString(), [messageKey]: message, ...fields })}\n`);
  } catch {
    // Nowhere left to report it.
  }
}

function check() {
  if (stopping) return;
  const now = Date.now();
  for (const entry of armed.values()) {
    if (now < entry.deadline) continue;
    stopping = true;
    const fields = { job: entry.job, id: entry.id, attempt: entry.attempt, signalAt: new Date(entry.signalAt).toISOString() };
    line("ERROR", "job.failed", { ...fields, reason: "the handler was still running after its signal; stopping the process" });
    line("ERROR", "watchdog.sigterm", fields);
    process.kill(process.pid, "SIGTERM");
    setTimeout(() => {
      line("ERROR", "watchdog.sigkill", fields);
      process.kill(process.pid, "SIGKILL");
    }, killDelayMs);
    return;
  }
}

setInterval(check, checkEveryMs);
