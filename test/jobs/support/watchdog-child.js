// Arms the watchdog, then behaves as a handler would, by mode:
// - `deadline` blocks its own event loop past the job's deadline, which comes before `blockedMs`;
// - `block` blocks it with two jobs armed whose deadlines are far off;
// - `late` blocks it with two jobs armed, only the second's deadline passing before `blockedMs`;
// - `paused` leaves its loop free until the test, which pauses the process, ends it;
// - `idle` blocks it for longer than `blockedMs` with nothing armed, then arms a job and exits;
// - `busy` blocks it again and again for less than `blockedMs`, then exits;
// - `disarm` disarms that job and arms a second, later one without blocking: the thread stopping the
//   process for the second, and only it, shows it read the disarm before checking.
import { writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { startWatchdog } from "../../../src/jobs/watchdog.js";

const mode = process.argv[2];
const watchdog = startWatchdog({ killDelayMs: 300, blockedMs: mode === "deadline" || mode === "late" ? 5_000 : 500, checkEveryMs: 20 });
// The app's own SIGTERM handler, which cannot run while the loop is blocked.
process.on("SIGTERM", () => {});

/** @param {number} ms */
function block(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until);
}

const now = Date.now();
const job = { job: "q", attempt: 0 };
const farOff = { signalAt: now + 60_000, deadline: now + 90_000 };
writeSync(1, `${JSON.stringify({ msg: "child.armed", at: now })}\n`);
if (mode === "disarm") {
  watchdog.arm("q/1/0", { ...job, id: "job-1", signalAt: now + 100, deadline: now + 200 });
  watchdog.disarm("q/1/0");
  watchdog.arm("q/2/0", { ...job, id: "job-2", signalAt: now + 300, deadline: now + 400 });
  setInterval(() => {}, 1_000);
} else if (mode === "busy") {
  watchdog.arm("q/1/0", { ...job, id: "job-1", ...farOff });
  for (let i = 0; i < 8; i++) {
    block(150);
    await sleep(50);
  }
  process.exit(0);
} else if (mode === "paused") {
  watchdog.arm("q/1/0", { ...job, id: "job-1", ...farOff });
  setInterval(() => {}, 1_000);
} else if (mode === "idle") {
  block(1_500);
  watchdog.arm("q/1/0", { ...job, id: "job-1", ...farOff });
  await sleep(300);
  process.exit(0);
} else {
  if (mode === "deadline") {
    watchdog.arm("q/1/0", { ...job, id: "job-1", signalAt: now + 100, deadline: now + 200 });
  } else if (mode === "late") {
    watchdog.arm("q/1/0", { ...job, id: "job-1", ...farOff });
    watchdog.arm("q/2/0", { ...job, id: "job-2", signalAt: now + 500, deadline: now + 1_000 });
  } else {
    watchdog.arm("q/1/0", { ...job, id: "job-1", ...farOff });
    watchdog.arm("q/2/0", { ...job, id: "job-2", ...farOff });
  }
  block(8_000);
  process.exit(0);
}
