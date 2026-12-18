// Arms the watchdog for a job, then blocks its own event loop as a runaway handler would. In
// `disarm` mode it disarms that job and arms a second, later one without blocking: the thread
// stopping the process for the second, and only it, shows it read the disarm before checking.
import { writeSync } from "node:fs";
import { startWatchdog } from "../../../src/jobs/watchdog.js";

const mode = process.argv[2];
const watchdog = startWatchdog({ killDelayMs: 300, checkEveryMs: 20 });
// The app's own SIGTERM handler, which cannot run while the loop is blocked.
process.on("SIGTERM", () => {});

const now = Date.now();
watchdog.arm("q/1/0", { job: "q", id: "job-1", attempt: 0, signalAt: now + 100, deadline: now + 200 });
writeSync(1, `${JSON.stringify({ msg: "child.armed", at: now })}\n`);
if (mode === "disarm") {
  watchdog.disarm("q/1/0");
  watchdog.arm("q/2/0", { job: "q", id: "job-2", attempt: 0, signalAt: now + 300, deadline: now + 400 });
  setInterval(() => {}, 1_000);
} else {
  const until = Date.now() + 10_000;
  while (Date.now() < until);
  process.exit(0);
}
