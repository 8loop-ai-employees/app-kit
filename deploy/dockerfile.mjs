#!/usr/bin/env node
// `dockerfile.mjs <app dir>` prints the Dockerfile the deploy builds that app with, relative to the
// working directory: the app's own when its app.yaml says `image: own`, the platform's otherwise. An
// app's CI builds the same one, from a checkout of app-kit's main beside the app's.
import path from "node:path";
import { resolveDockerfile } from "./app.mjs";
import { command } from "./github.mjs";

try {
  console.log(path.relative(process.cwd(), await resolveDockerfile(process.argv[2] ?? ".")));
} catch (err) {
  console.log(command("error", /** @type {Error} */ (err).message));
  process.exitCode = 1;
}
