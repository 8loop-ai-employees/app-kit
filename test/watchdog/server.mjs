// A kit server with one queue, expireIn 2 minutes, whose first attempt blocks the event loop for
// good. With SEND=1 it queues that job. No platform sends it ticks, so it runs them itself.
import { setTimeout as sleep } from "node:timers/promises";
import { jobs, runTick } from "../../src/jobs/index.js";
import { createApp } from "../../src/server/create-app.js";

const JOB_ID = "6f1c2a52-8d3e-4b7a-9c41-0e5d7f8a9b10";

jobs.define(
  "block",
  (_data, { job }) => {
    if (job.retryCount > 0) return;
    for (;;);
  },
  { expireIn: 2, retryDelay: 0, retryBackoff: false },
);

await createApp().start();
if (process.env.SEND === "1") await jobs.send("block", {}, { id: JOB_ID });

for (;;) {
  const { status } = await runTick();
  if (status === 503) break;
  await sleep(5_000);
}
