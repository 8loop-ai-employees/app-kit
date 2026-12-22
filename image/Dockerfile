# The platform's recipe, which every app's image is built with unless its app.yaml says `image: own`.
# deploy.yml builds the app's checkout with it, from app-kit's main, on linux/amd64, so a new base
# image or Node release reaches every such app at its next push, whatever kit tag it pins. A new Node
# major here goes with a kit release whose engines admit it; let the kit's image test pass on any change
# first.

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
# git, and the CA certificates it needs over https, for the kit, a github: dependency.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# The whole app before the install, not package.json alone: a dependency's or the app's own install
# script may read any file of the repo, and no app can change this recipe to copy one earlier.
COPY . .
# NODE_ENV stays unset here: production would leave out the dev dependencies the build runs on.
RUN npm ci --no-audit --no-fund --no-update-notifier
RUN npm run build
# The run stage keeps owners and modes, so what the build left to uid 1000, or open to anyone, would be
# writable by the app there; here the change adds no second copy of the app to the image. An .npmrc,
# the root's or a nested package's, may hold a registry token the install or build needed, and the app
# needs none.
RUN npm prune --omit=dev --no-audit --no-fund --no-update-notifier \
  && find . -name .npmrc ! -type d -delete \
  && chown -R root:root . \
  && chmod -R go-w .

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
# /tmp is the one place the app writes: it is the volume Cloud Run sizes and the kit reports on,
# while a write anywhere else would fill the instance's memory unseen.
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/* \
  && chown -R root:root /home/node \
  && chmod 0755 /var/tmp /run/lock
ENV NODE_ENV=production HOME=/tmp
WORKDIR /app
COPY --from=build /app ./
USER 1000:1000
# tini is PID 1 and Node its child, so the kit's watchdog can SIGKILL its own process, and tini
# passes Cloud Run's SIGTERM on. The kit refuses to start as PID 1.
ENTRYPOINT ["tini", "--"]
CMD ["node", "server/index.mjs"]
