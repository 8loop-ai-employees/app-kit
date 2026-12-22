#!/usr/bin/env node
// deploy.yml's first step on the app: `resolve.mjs <app dir>` writes what the later steps name, as
// the step's outputs.
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { resolveApp } from "./app.mjs";
import { command } from "./github.mjs";

try {
  const app = await resolveApp(process.argv[2] ?? ".");
  const outputs = {
    app: app.app,
    provider: app.provider,
    service_account: app.serviceAccount,
    registry_host: app.registryHost,
    image: app.image,
    // Relative to the workspace, as the build step names its context.
    dockerfile: path.relative(process.cwd(), app.dockerfile),
  };
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  await appendFile(/** @type {string} */ (process.env.GITHUB_OUTPUT), lines.join(""));
  console.log(`deploying ${app.app} in ${app.dc}, as ${app.serviceAccount}, built with ${app.imageSource === "own" ? "its own Dockerfile" : "the platform's Dockerfile"}`);
} catch (err) {
  console.log(command("error", /** @type {Error} */ (err).message));
  process.exitCode = 1;
}
