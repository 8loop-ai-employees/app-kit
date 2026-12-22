// Added to the app under test as server/index.mjs's first import: one queue, expireIn 2 minutes,
// whose handler blocks the event loop for good. Nothing sends the container the platform's tick, so
// it sends one job and runs the ticks itself, from the kit the app installed.
import { jobs } from "@8loop/app-kit";
import { runTick } from "../node_modules/@8loop/app-kit/src/jobs/index.js";

jobs.define(
  "block",
  () => {
    for (;;);
  },
  { expireIn: 2 },
);

/** Called once the app's start() has returned. */
export async function sendAndTick() {
  await jobs.send("block", {});
  for (;;) {
    await runTick();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}
