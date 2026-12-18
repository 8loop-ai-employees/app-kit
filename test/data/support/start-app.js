// Starts the kit's server as an app's entry point does, then exits once it listens.
import { createApp } from "../../../src/server/create-app.js";

const server = await createApp({ migrationsDir: process.argv[2] }).start({ port: 0, host: "127.0.0.1" });
server.close();
process.exit(0);
