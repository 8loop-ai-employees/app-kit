// A kit server with one queue, expireIn 2 minutes, whose first attempt never ends: QUEUE=block blocks
// the event loop, QUEUE=ignore only ignores its signal. With SEND=1 it queues that job. No platform
// sends it ticks, so it runs them itself.
import { setTimeout as sleep } from "node:timers/promises";
import { jobs, runTick } from "../../src/jobs/index.js";
import { log } from "../../src/log.js";
import { createApp } from "../../src/server/create-app.js";

const queue = process.env.QUEUE ?? "block";

jobs.define(
  queue,
  (_data, { job, signal }) => {
    if (job.retryCount > 0) return;
    if (queue === "ignore") {
      signal.addEventListener("abort", () => log.info("test.signalled"));
      return new Promise(() => {});
    }
    for (;;);
  },
  { expireIn: 2, retryDelay: 0, retryBackoff: false },
);

await createApp().start();
if (process.env.SEND === "1") await jobs.send(queue, {}, { id: process.env.JOB_ID });

for (;;) {
  const { status } = await runTick();
  if (status === 503) break;
  await sleep(5_000);
}
