#!/usr/bin/env node
const USAGE = `usage: app-kit <command> [dir]

  check [dir]   check an app repo against the platform's standard (reads files only)
  dev [dir]     run the app locally: a Postgres in Docker, a local sign-in, and npm run dev
`;

const [command, ...args] = process.argv.slice(2);

/** @type {Record<string, () => Promise<number>>} */
const commands = {
  check: async () => (await import("../src/cli/check.js")).runCheck(args),
  dev: async () => (await import("../src/cli/dev.js")).runDev(args),
};

if (!command || !Object.hasOwn(commands, command)) {
  process.stderr.write(command && command !== "help" && command !== "--help" ? `app-kit: unknown command ${command}\n${USAGE}` : USAGE);
  process.exitCode = command === "help" || command === "--help" ? 0 : 2;
} else {
  try {
    process.exitCode = await commands[command]();
  } catch (err) {
    process.stderr.write(`app-kit ${command}: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
