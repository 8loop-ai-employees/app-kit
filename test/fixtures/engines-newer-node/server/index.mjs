import { createApp, jobs, requireUser } from "@8loop/app-kit";
import { reportsRouter } from "./reports.mjs";

const { app, start } = createApp();

// Recurring work is a scheduled job, never a setInterval; the session is a bearer, never a cookie.
jobs.define("refresh-report", async (data, { signal }) => {
  await fetch("https://example.org/report", { signal });
});
jobs.schedule("refresh-report", "*/15 * * * *");

app.use("/api/reports", requireUser, reportsRouter);

await start();
