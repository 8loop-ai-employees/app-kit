# The image the watchdog test runs: the kit and a server whose one job blocks its event loop.
# Built from the kit's root by run.mjs.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
WORKDIR /kit
COPY package.json package-lock.json MIN_VERSION ./
COPY bin ./bin
RUN npm ci --omit=dev --no-fund --no-update-notifier
COPY schema ./schema
COPY src ./src
COPY test/watchdog/server.mjs ./test/watchdog/server.mjs
USER node
CMD ["node", "test/watchdog/server.mjs"]
